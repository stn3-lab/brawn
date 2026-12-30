import { test, vi } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { safeRealpath,
  rmWithRetry,
} from "../shared/utils";
import {
  applyWorktreeToRepo,
  captureWorkspaceTree,
  clearWarmWorktreePool,
  createWorktree,
  getDiffSummary,
  getIncrementalDiffSummary,
  getTreeRangeDiffSummary,
  invalidateDiffCache,
  listWorktreeChangedPaths,
  removeWorktree,
  runGit,
  waitForWarmPoolIdle,
} from "./git_ops";
import { JobManager } from "./manager";

(() => {
function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    rmWithRetry(dir);
  }
}

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, `git ${args.join(" ")} failed: ${result.stderr}`);
  return (result.stdout ?? "").trim();
}

function initRepo(): string {
  const repo = tmpDir("brawn-git-");
  git(repo, ["init", "-q"]);
  git(repo, ["config", "user.email", "tests@brawn.local"]);
  git(repo, ["config", "user.name", "Brawn Tests"]);
  git(repo, ["config", "core.autocrlf", "false"]);
  fs.writeFileSync(path.join(repo, "a.txt"), "one\n", "utf8");
  fs.mkdirSync(path.join(repo, "sub"), { recursive: true });
  fs.writeFileSync(path.join(repo, "sub", "inner.txt"), "inner\n", "utf8");
  git(repo, ["add", "-A"]);
  git(repo, ["commit", "-q", "-m", "init"]);
  return repo;
}

test("git_ops creates a worktree with subdirectory offset and cleans it up", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let repoRoot: string | null = null;
  try {
    const created = await createWorktree(path.join(repo, "sub"), worktreePath, branch);
    repoRoot = created.repo_root;
    assert.equal(created.branch, branch);
    assert.equal(created.repo_root, safeRealpath(repo));
    assert.equal(created.effective_cwd, safeRealpath(path.join(worktreePath, "sub")));
    assert.equal(created.source_had_uncommitted_changes, false);
    assert.ok(fs.existsSync(path.join(worktreePath, "sub", "inner.txt")));

    const removed = await removeWorktree(created.repo_root, created.worktree_root, branch);
    assert.equal(removed.cleaned, true);
    assert.equal(fs.existsSync(worktreePath), false);
  } finally {
    if (repoRoot) {
      spawnSync("git", ["worktree", "prune"], { cwd: repoRoot });
    }
    cleanup(repo, worktreeParent);
  }
});

test("runGit merges partial caller env over process.env without stripping inherited vars", async () => {
  const repo = initRepo();
  const previousCount = process.env.GIT_CONFIG_COUNT;
  const previousKey0 = process.env.GIT_CONFIG_KEY_0;
  const previousValue0 = process.env.GIT_CONFIG_VALUE_0;
  try {
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "brawn.inherited";
    process.env.GIT_CONFIG_VALUE_0 = "yes";
    const partialEnv: NodeJS.ProcessEnv = {
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_1: "brawn.partial",
      GIT_CONFIG_VALUE_1: "call-only",
    };

    const inherited = await runGit(repo, ["config", "--get", "brawn.inherited"], 10_000, partialEnv);
    assert.equal(inherited.returncode, 0, inherited.stderr);
    assert.equal(inherited.stdout.trim(), "yes");

    const partial = await runGit(repo, ["config", "--get", "brawn.partial"], 10_000, partialEnv);
    assert.equal(partial.returncode, 0, partial.stderr);
    assert.equal(partial.stdout.trim(), "call-only");
  } finally {
    if (previousCount === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = previousCount;
    if (previousKey0 === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = previousKey0;
    if (previousValue0 === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = previousValue0;
    cleanup(repo);
  }
});

test("background runGit unrefs its child process and stdio streams", async () => {
  const unrefCalls: string[] = [];
  vi.resetModules();
  vi.doMock("node:child_process", async () => {
    const { EventEmitter } = await import("node:events");
    return {
      spawn: () => {
        const stdout = Object.assign(new EventEmitter(), {
          unref: () => unrefCalls.push("stdout"),
        });
        const stderr = Object.assign(new EventEmitter(), {
          unref: () => unrefCalls.push("stderr"),
        });
        const child = Object.assign(new EventEmitter(), {
          stdout,
          stderr,
          stdin: null,
          pid: 4_242,
          kill: () => {},
          unref: () => unrefCalls.push("child"),
        });
        setImmediate(() => child.emit("close", 0));
        return child;
      },
      execFile: () => {
        throw new Error("background runGit must not use execFile");
      },
      spawnSync: () => {
        throw new Error("background runGit must not use spawnSync");
      },
    };
  });
  try {
    const freshGitOps = await import("./git_ops");
    const res = await freshGitOps.runGit("/tmp", ["status"], 1_000, undefined, {
      background: true,
    });
    assert.equal(res.returncode, 0);
    assert.deepEqual(unrefCalls, ["child", "stdout", "stderr"]);
  } finally {
    vi.doUnmock("node:child_process");
    vi.resetModules();
  }
});

test("git_ops applies worktree changes (including untracked) back to the repo", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    created = await createWorktree(repo, worktreePath, branch);
    fs.appendFileSync(path.join(worktreePath, "a.txt"), "two\n");
    fs.writeFileSync(path.join(worktreePath, "new.txt"), "brand new\n", "utf8");

    const summary = await getDiffSummary(worktreePath, true);
    assert.equal(summary.is_git_repo, true);
    assert.equal(summary.changed_files_total, 2);
    assert.equal(summary.diff_truncated, false);
    assert.ok(summary.diff?.includes("+two"));

    const applied = await applyWorktreeToRepo(worktreePath, repo);
    assert.equal(applied.applied, true);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\ntwo\n");
    assert.equal(fs.readFileSync(path.join(repo, "new.txt"), "utf8"), "brand new\n");
    assert.ok(applied.changed_files?.some((line) => line.includes("a.txt")));
    assert.ok(applied.changed_files?.some((line) => line.includes("new.txt")));
  } finally {
    if (created) {
      await removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});

test("createWorktree rejects an unborn HEAD with an actionable error", async () => {
  const repo = tmpDir("brawn-git-unborn-");
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  try {
    git(repo, ["init", "-q"]);
    fs.writeFileSync(path.join(repo, "first.txt"), "first\n", "utf8");
    await assert.rejects(
      () => createWorktree(repo, worktreePath, "brawn/unborn"),
      /no commits yet|unborn HEAD/i,
    );
    assert.equal(fs.existsSync(worktreePath), false);
  } finally {
    cleanup(repo, worktreeParent);
  }
});

test("getDiffSummary handles an unborn HEAD without reporting no changes", async () => {
  const repo = tmpDir("brawn-git-unborn-");
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "tests@brawn.local"]);
    git(repo, ["config", "user.name", "Brawn Tests"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(repo, "hello.txt"), "hello\nworld\n", "utf8");

    const untracked = await getDiffSummary(repo, true);
    assert.equal(untracked.is_git_repo, true);
    assert.equal(untracked.changed_files_total, 1);
    assert.ok(untracked.changed_files.some((line) => line.includes("hello.txt")));
    assert.ok(untracked.diff_stat.length > 0);
    assert.ok(untracked.changed_file_stats?.some((stat) => stat.path === "hello.txt"));

    git(repo, ["add", "hello.txt"]);
    const staged = await getDiffSummary(repo, true);
    assert.equal(staged.is_git_repo, true);
    assert.ok(staged.changed_files.some((line) => line.includes("hello.txt")));
    assert.match(staged.diff_stat, /hello\.txt/);
    assert.ok(String(staged.diff).includes("+hello"));
  } finally {
    cleanup(repo);
  }
});

test("removeWorktree reports branch cleanup failures honestly", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/honest-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    const created = await createWorktree(repo, worktreePath, branch);
    const removed = await removeWorktree(
      created.repo_root,
      created.worktree_root,
      "brawn/does-not-exist",
    );
    assert.equal(removed.cleaned, false);
    assert.ok(removed.messages.some((message) => /Branch delete failed/.test(message)));
    assert.equal(fs.existsSync(worktreePath), false);
  } finally {
    spawnSync("git", ["worktree", "prune"], { cwd: repo });
    cleanup(repo, worktreeParent);
  }
});

test("removeWorktree reports a failed git worktree removal", async () => {
  const repo = initRepo();
  const plainDir = tmpDir("brawn-not-a-worktree-");
  try {
    const removed = await removeWorktree(repo, plainDir, null);
    assert.equal(removed.cleaned, false);
    assert.ok(removed.messages.some((message) => /Worktree remove failed/.test(message)));
    assert.equal(fs.existsSync(plainDir), false);
  } finally {
    cleanup(repo, plainDir);
  }
});

test("getDiffSummary reports non-repos", async () => {
  const dir = tmpDir();
  try {
    assert.deepEqual(await getDiffSummary(dir), { is_git_repo: false, changed_files: [], diff_stat: "" });
  } finally {
    cleanup(dir);
  }
});

test("invalidateDiffCache refreshes a diff cached while a job was running", async () => {
  const repo = initRepo();
  try {
    const primed = await getDiffSummary(repo, false, 250, 60_000);
    assert.deepEqual(primed.changed_file_stats ?? [], []);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n", "utf8");
    const stale = await getDiffSummary(repo, false, 250, 60_000);
    assert.deepEqual(stale.changed_file_stats ?? [], []);

    invalidateDiffCache(repo);
    const fresh = await getDiffSummary(repo, false, 250, 60_000);
    assert.equal(fresh.changed_file_stats?.[0]?.path, "a.txt");
    assert.equal(fresh.changed_file_stats?.[0]?.additions, 1);
  } finally {
    cleanup(repo);
  }
});

test("getDiffSummary honours its cache TTL", async () => {
  const dir = tmpDir();
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@example.com"]);
    git(repo, ["config", "user.name", "t"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    const cached = await getDiffSummary(repo, false, 250, 60_000);
    assert.equal(cached.changed_files_total, 0);

    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    const stillCached = await getDiffSummary(repo, false, 250, 60_000);
    assert.equal(stillCached.changed_files_total, 0);

    const fresh = await getDiffSummary(repo, false, 250, 0);
    assert.equal(fresh.changed_files_total, 1);
    assert.ok(fresh.changed_files[0].includes("a.txt"));
  } finally {
    cleanup(dir);
  }
});

test("applyWorktreeToRepo preserves tracked symlinks without dereferencing", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-symlink-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/symlink-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    fs.symlinkSync("a.txt", path.join(repo, "link_a.txt"));
    git(repo, ["add", "link_a.txt"]);
    git(repo, ["commit", "-qm", "add symlink"]);

    const created = await createWorktree(repo, worktreePath, branch);
    fs.writeFileSync(path.join(created.worktree_root, "a.txt"), "updated\n", "utf8");
    const applied = await applyWorktreeToRepo(created.worktree_root, created.repo_root);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(fs.lstatSync(path.join(repo, "link_a.txt")).isSymbolicLink(), true);
    assert.equal(fs.readlinkSync(path.join(repo, "link_a.txt")), "a.txt");
    const status = spawnSync("git", ["status", "--short"], {
      cwd: repo,
      encoding: "utf8",
    }).stdout.trim();
    assert.equal(status, "M a.txt");
  } finally {
    spawnSync("git", ["worktree", "remove", "--force", worktreePath], { cwd: repo });
    spawnSync("git", ["branch", "-D", branch], { cwd: repo });
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo includes worker-committed edits when base_commit is recorded", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-commit-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/committed-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    created = await createWorktree(repo, worktreePath, branch);
    assert.ok(created.base_commit && /^[0-9a-f]{40,64}$/i.test(created.base_commit));

    fs.writeFileSync(path.join(created.worktree_root, "a.txt"), "committed-edit\n", "utf8");
    fs.writeFileSync(path.join(created.worktree_root, "committed-new.txt"), "new-commit\n", "utf8");
    git(created.worktree_root, ["add", "-A"]);
    git(created.worktree_root, ["commit", "-q", "-m", "worker commit"]);

    const summary = await getDiffSummary(created.worktree_root, true, 250, 0, created.base_commit);
    assert.equal(summary.is_git_repo, true);
    assert.ok(summary.changed_files.includes("a.txt"));
    assert.ok(summary.changed_files.includes("committed-new.txt"));
    assert.match(summary.diff ?? "", /\+committed-edit/);

    const applied = await applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "committed-edit\n");
    assert.equal(fs.readFileSync(path.join(repo, "committed-new.txt"), "utf8"), "new-commit\n");
  } finally {
    if (created) {
      await removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo leaves target repo untouched on merge conflict and handles parallel conflicting worktrees", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-conflict-");
  const wt1Path = path.join(worktreeParent, "wt1");
  const wt2Path = path.join(worktreeParent, "wt2");
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const branch1 = `brawn/conflict-1-${suffix}`;
  const branch2 = `brawn/conflict-2-${suffix}`;
  let wt1: Awaited<ReturnType<typeof createWorktree>> | null = null;
  let wt2: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    wt1 = await createWorktree(repo, wt1Path, branch1);
    wt2 = await createWorktree(repo, wt2Path, branch2);

    fs.writeFileSync(path.join(wt1.worktree_root, "a.txt"), "winner-edit\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktree_root, "a.txt"), "conflicting-edit\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktree_root, "collateral.txt"), "must-not-land\n", "utf8");

    const first = await applyWorktreeToRepo(wt1.worktree_root, repo, wt1.base_commit);
    assert.equal(first.applied, true);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "winner-edit\n");

    const second = await applyWorktreeToRepo(wt2.worktree_root, repo, wt2.base_commit);
    assert.equal(second.applied, false);
    assert.match(String(second.error), /git apply --check; target repo left untouched/);
    // Target repo remains untouched: winner's edit stays intact and collateral file is NOT created.
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "winner-edit\n");
    assert.equal(fs.existsSync(path.join(repo, "collateral.txt")), false);
  } finally {
    if (wt1) await removeWorktree(wt1.repo_root, wt1.worktree_root, branch1);
    if (wt2) await removeWorktree(wt2.repo_root, wt2.worktree_root, branch2);
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo applies binary files and file deletions accurately", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-bindel-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/bindel-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    created = await createWorktree(repo, worktreePath, branch);
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0x00, 0x7f]);
    fs.writeFileSync(path.join(created.worktree_root, "icon.bin"), binaryPayload);
    fs.rmSync(path.join(created.worktree_root, "sub", "inner.txt"));

    const applied = await applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.deepEqual(fs.readFileSync(path.join(repo, "icon.bin")), binaryPayload);
    assert.equal(fs.existsSync(path.join(repo, "sub", "inner.txt")), false);
  } finally {
    if (created) {
      await removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});

test("worktree create -> incremental diff -> range diff -> merge -> remove works asynchronously", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-git-async-"));
  try {
    const repo = path.join(root, "repo");
    const wtRoot = path.join(root, "wt", "async-1");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
    fs.writeFileSync(path.join(repo, ".gitignore"), ".env\n");
    fs.writeFileSync(path.join(repo, "app.ts"), "export const v = 1;\n");
    execFileSync("git", ["add", ".gitignore", "app.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });
    fs.writeFileSync(path.join(repo, ".env"), "LOCAL=true\n");

    const created = await createWorktree(repo, wtRoot, "brawn/async-1");
    assert.ok(fs.existsSync(created.worktree_root));
    assert.deepEqual(created.warmup?.copied_env_files, [".env"]);

    const baseline = await captureWorkspaceTree(created.worktree_root);
    assert.ok(baseline);

    fs.writeFileSync(path.join(created.worktree_root, "app.ts"), "export const v = 2;\n");
    fs.writeFileSync(path.join(created.worktree_root, "extra.ts"), "export const e = 3;\n");

    const inc = await getIncrementalDiffSummary(created.worktree_root, baseline, true, 50);
    assert.ok(inc);
    assert.equal(inc.changed_files_total, 2);
    assert.match(inc.diff ?? "", /export const v = 2/);

    const range = await getTreeRangeDiffSummary(
      created.worktree_root,
      baseline,
      inc.end_tree,
      true,
      50,
    );
    assert.ok(range);
    assert.equal(range.changed_files_total, 2);
    assert.match(range.diff ?? "", /export const v = 2/);

    const diff = await getDiffSummary(created.worktree_root, true, 50);
    assert.equal(diff.is_git_repo, true);
    assert.ok(diff.changed_files.includes("app.ts"));

    const merged = await applyWorktreeToRepo(created.worktree_root, repo);
    assert.equal(merged.applied, true);
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const v = 2;\n");
    assert.equal(fs.readFileSync(path.join(repo, "extra.ts"), "utf8"), "export const e = 3;\n");

    const removed = await removeWorktree(repo, created.worktree_root, created.branch);
    assert.equal(removed.cleaned, true);
    assert.equal(fs.existsSync(created.worktree_root), false);
  } finally {
    rmWithRetry(root);
  }
});

test("JobManager async hot paths: dispatchTask -> getTaskDetails -> resumeTask -> manageJob", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-jm-async-"));
  try {
    const repo = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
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

    const job = await manager.dispatchTask({
      executor: "codex",
      prompt: "edit file",
      cwd: repo,
      useWorktree: true,
    });
    await manager.waitOrPoll([String(job.job_id)], 10);

    const details = await manager.getTaskDetails(String(job.job_id), { includeDiff: true });
    assert.equal(details.status, "completed");
    assert.equal(details.git?.is_git_repo, true);
    assert.match(String(details.git?.diff ?? ""), /export const n = 2/);

    const meta = manager.loadMeta(String(job.job_id));
    if (!meta.session_id) {
      meta.session_id = "sess-async-1";
      manager.saveMeta(meta);
    }

    const resumed = await manager.resumeTask(String(job.job_id), "follow-up check");
    await manager.waitOrPoll([String(resumed.job_id)], 10);
    const resumedMeta = manager.loadMeta(String(resumed.job_id));
    assert.equal(resumedMeta.parent_job_id, job.job_id);
    assert.equal(resumedMeta.status, "completed");

    const cleaned = await manager.manageJob("cleanup_worktree", String(job.job_id));
    assert.equal(cleaned.cleaned, true);
    assert.equal(manager.loadMeta(String(job.job_id)).worktree_status, "cleaned");
  } finally {
    rmWithRetry(root);
  }
});

test("mergeWorktree allows glob allowed_paths and mergeWorktrees merges disjoint worktrees sequentially", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-batch-merge-"));
  try {
    const repo = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(path.join(repo, "packages", "rate-limiter", "src"), { recursive: true });
    fs.mkdirSync(path.join(repo, "packages", "cache", "src"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "packages", "rate-limiter", "src", "index.mjs"), "export const rl = 1;\n");
    fs.writeFileSync(path.join(repo, "packages", "cache", "src", "index.mjs"), "export const c = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const manager = new JobManager(stateDir, {
      env: { PATH: process.env.PATH },
      buildCliCommand: (_exec, prompt, effectiveCwd) => {
        const target = prompt.includes("rate-limiter")
          ? path.join(effectiveCwd, "packages", "rate-limiter", "src", "index.mjs")
          : prompt.includes("outside")
            ? path.join(effectiveCwd, "packages", "cache", "src", "index.mjs")
            : path.join(effectiveCwd, "packages", "cache", "src", "index.mjs");
        const content = prompt.includes("rate-limiter") ? "export const rl = 2;\n" : "export const c = 2;\n";
        return [
          [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)});`,
          ],
          null,
        ];
      },
    });

    const jobA = await manager.dispatchTask({
      executor: "codex",
      prompt: "update rate-limiter",
      cwd: repo,
      useWorktree: true,
      allowedPaths: ["packages/rate-limiter/**"],
    });
    const jobB = await manager.dispatchTask({
      executor: "codex",
      prompt: "update cache",
      cwd: repo,
      useWorktree: true,
      allowedPaths: ["packages/cache/**"],
    });
    const jobBlocked = await manager.dispatchTask({
      executor: "codex",
      prompt: "outside edit",
      cwd: repo,
      useWorktree: true,
      allowedPaths: ["packages/rate-limiter/**"],
    });
    await manager.waitOrPoll([String(jobA.job_id), String(jobB.job_id), String(jobBlocked.job_id)], 10);

    // Batch merge succeeds for both disjoint worktrees with glob allowed_paths,
    // while cleanly reporting the out-of-scope third task in `failed`.
    const batch = await manager.mergeWorktrees(
      [String(jobA.job_id), String(jobB.job_id), String(jobBlocked.job_id)],
      { cleanup: true },
    );
    assert.equal(batch.ok, false);
    assert.deepEqual(
      batch.merged.map((m) => m.task_id),
      [String(jobA.job_id), String(jobB.job_id)],
    );
    assert.equal(batch.failed.length, 1);
    assert.equal(batch.failed[0].task_id, String(jobBlocked.job_id));
    assert.equal(batch.failed[0].blocked_by_allowed_paths, true);

    assert.equal(
      fs.readFileSync(path.join(repo, "packages", "rate-limiter", "src", "index.mjs"), "utf8"),
      "export const rl = 2;\n",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "packages", "cache", "src", "index.mjs"), "utf8"),
      "export const c = 2;\n",
    );
    assert.equal(manager.loadMeta(String(jobA.job_id)).worktree_status, "cleaned");
    assert.equal(manager.loadMeta(String(jobB.job_id)).worktree_status, "cleaned");

    await manager.manageJob("cleanup_worktree", String(jobBlocked.job_id));
  } finally {
    rmWithRetry(root);
  }
});

test("batch mergeWorktrees with cleanup leaves ONLY the main repo in git worktree list even with warm pool enabled", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-batch-clean-wt-"));
  try {
    const repo = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(path.join(repo, "pkg-a"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg-b"), { recursive: true });
    fs.mkdirSync(path.join(repo, "pkg-c"), { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "pkg-a", "a.ts"), "export const a = 1;\n");
    fs.writeFileSync(path.join(repo, "pkg-b", "b.ts"), "export const b = 1;\n");
    fs.writeFileSync(path.join(repo, "pkg-c", "c.ts"), "export const c = 1;\n");
    execFileSync("git", ["add", "-A"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const manager = new JobManager(stateDir, {
      env: {
        PATH: process.env.PATH,
        BRAWN_WORKTREE_WARM_POOL: "1",
        BRAWN_WORKTREE_WARMUP: "0",
      },
      buildCliCommand: (_exec, prompt, effectiveCwd) => {
        const key = prompt.includes("edit-pkg-a")
          ? "a"
          : prompt.includes("edit-pkg-b")
            ? "b"
            : "c";
        const target = path.join(effectiveCwd, `pkg-${key}`, `${key}.ts`);
        const content = `export const ${key} = 2;\n`;
        return [
          [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)});`,
          ],
          null,
        ];
      },
    });

    const [jobA, jobB, jobC] = await Promise.all([
      manager.dispatchTask({ executor: "codex", prompt: "edit-pkg-a", cwd: repo, useWorktree: true }),
      manager.dispatchTask({ executor: "codex", prompt: "edit-pkg-b", cwd: repo, useWorktree: true }),
      manager.dispatchTask({ executor: "codex", prompt: "edit-pkg-c", cwd: repo, useWorktree: true }),
    ]);
    await manager.waitOrPoll([String(jobA.job_id), String(jobB.job_id), String(jobC.job_id)], 10);

    const batch = await manager.mergeWorktrees(
      [String(jobA.job_id), String(jobB.job_id), String(jobC.job_id)],
      { cleanup: true },
    );
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.equal(batch.merged.length, 3);
    assert.equal(batch.failed.length, 0);

    assert.equal(fs.readFileSync(path.join(repo, "pkg-a", "a.ts"), "utf8"), "export const a = 2;\n");
    assert.equal(fs.readFileSync(path.join(repo, "pkg-b", "b.ts"), "utf8"), "export const b = 2;\n");
    assert.equal(fs.readFileSync(path.join(repo, "pkg-c", "c.ts"), "utf8"), "export const c = 2;\n");

    const wtList = execFileSync("git", ["worktree", "list", "--porcelain"], {
      cwd: repo,
      encoding: "utf8",
    });
    const worktreePaths = wtList
      .split(/\r?\n/)
      .filter((line) => line.startsWith("worktree "))
      .map((line) => safeRealpath(line.slice("worktree ".length).trim()));
    assert.deepEqual(worktreePaths, [safeRealpath(repo)]);

    const leftoverBranches = execFileSync("git", ["branch", "--list", "brawn/*"], {
      cwd: repo,
      encoding: "utf8",
    }).trim();
    assert.equal(leftoverBranches, "");
  } finally {
    await clearWarmWorktreePool();
    rmWithRetry(root);
  }
});

test("mergeWorktree on resumed child job resolves ancestor worktree, cleans up, and deduplicates batch merge", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-resumed-merge-"));
  try {
    const repo = path.join(root, "repo");
    const stateDir = path.join(root, "state");
    fs.mkdirSync(repo, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repo });
    execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
    execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repo });
    fs.writeFileSync(path.join(repo, "app.ts"), "export const step = 0;\n");
    execFileSync("git", ["add", "app.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

    const manager = new JobManager(stateDir, {
      env: { PATH: process.env.PATH, BRAWN_WORKTREE_WARM_POOL: "0", BRAWN_WORKTREE_WARMUP: "0" },
      buildCliCommand: (_exec, prompt, effectiveCwd) => {
        const target = path.join(effectiveCwd, "app.ts");
        const content = prompt.includes("follow-up")
          ? "export const step = 2;\n"
          : "export const step = 1;\n";
        return [
          [
            process.execPath,
            "-e",
            `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(target)}, ${JSON.stringify(content)}); console.log(JSON.stringify({ type: "thread.started", thread_id: "sess-resumed-wt" }));`,
          ],
          null,
        ];
      },
    });

    // 1. Single mergeWorktree(childId, true)
    const parent = await manager.dispatchTask({
      executor: "codex",
      prompt: "initial edit",
      cwd: repo,
      useWorktree: true,
    });
    const parentId = String(parent.job_id);
    const wtRoot = String(parent.worktree_root);
    await manager.waitOrPoll([parentId], 10);
    const parentMeta = manager.loadMeta(parentId);
    if (!parentMeta.session_id) {
      parentMeta.session_id = "sess-resumed-wt";
      manager.saveMeta(parentMeta);
    }

    const child = await manager.resumeTask(parentId, "follow-up edit");
    const childId = String(child.job_id);
    await manager.waitOrPoll([childId], 10);
    assert.equal(manager.loadMeta(childId).parent_job_id, parentId);
    assert.equal(manager.loadMeta(childId).worktree ?? null, null);

    const merged = await manager.mergeWorktree(childId, true);
    assert.equal(merged.applied, true, JSON.stringify(merged));
    assert.equal(merged.cleanup?.cleaned, true);
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const step = 2;\n");
    assert.equal(fs.existsSync(wtRoot), false, "worktree directory must be removed");
    assert.equal(manager.loadMeta(childId).worktree_status, "cleaned");
    assert.equal(manager.loadMeta(parentId).worktree_status, "cleaned");

    // Commit part 1's merged edits so part 2 starts from a clean repo HEAD.
    execFileSync("git", ["add", "app.ts"], { cwd: repo });
    execFileSync("git", ["commit", "-q", "-m", "apply part 1"], { cwd: repo });

    // 2. Batch mergeWorktrees([parentId2, childId2]) deduplicates by ownerJobId
    const parent2 = await manager.dispatchTask({
      executor: "codex",
      prompt: "initial edit",
      cwd: repo,
      useWorktree: true,
    });
    const parent2Id = String(parent2.job_id);
    await manager.waitOrPoll([parent2Id], 10);
    const p2Meta = manager.loadMeta(parent2Id);
    if (!p2Meta.session_id) {
      p2Meta.session_id = "sess-resumed-wt-2";
      manager.saveMeta(p2Meta);
    }
    const child2 = await manager.resumeTask(parent2Id, "follow-up edit");
    const child2Id = String(child2.job_id);
    await manager.waitOrPoll([child2Id], 10);
    // Write a distinct change in the shared worktree so the patch is non-empty.
    fs.writeFileSync(path.join(String(parent2.worktree_root), "app.ts"), "export const step = 3;\n");

    const batch = await manager.mergeWorktrees([parent2Id, child2Id], { cleanup: true });
    assert.equal(batch.ok, true, JSON.stringify(batch));
    assert.equal(batch.merged.length, 1, "parent + resumed child sharing one worktree must not double-merge");
    assert.equal(batch.failed.length, 0);
    assert.equal(fs.readFileSync(path.join(repo, "app.ts"), "utf8"), "export const step = 3;\n");
    assert.equal(manager.loadMeta(parent2Id).worktree_status, "cleaned");
    assert.equal(manager.loadMeta(child2Id).worktree_status, "cleaned");
  } finally {
    await clearWarmWorktreePool();
    rmWithRetry(root);
  }
});

test("createWorktree snapshots dirty tracked, deleted, staged, and untracked files in cold & warm worktrees without mutating primary index or HEAD", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-dirty-");
  const coldPath = path.join(worktreeParent, "cold");
  const warmSeedPath = path.join(worktreeParent, "warm-seed");
  const warmClaimPath = path.join(worktreeParent, "warm-claim");
  let coldWt: Awaited<ReturnType<typeof createWorktree>> | null = null;
  let warmSeedWt: Awaited<ReturnType<typeof createWorktree>> | null = null;
  let warmClaimWt: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    // 1. Clean repo keeps fast HEAD baseline with zero extra snapshot commit.
    const headBefore = git(repo, ["rev-parse", "HEAD"]);
    warmSeedWt = await createWorktree(repo, warmSeedPath, "brawn/dirty-seed", {
      BRAWN_WORKTREE_WARM_POOL: "1",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    assert.equal(warmSeedWt.source_had_uncommitted_changes, false);
    assert.equal(warmSeedWt.dirty_snapshot_applied, false);
    assert.equal(warmSeedWt.base_commit, headBefore);
    assert.equal(warmSeedWt.head_commit, headBefore);
    assert.deepEqual(warmSeedWt.skipped_untracked_files, []);
    await waitForWarmPoolIdle(warmSeedWt.repo_root);

    // 2. Make the primary repo dirty with unstaged edit, staged new file, deletion, and untracked file.
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ndirty-unstaged\n", "utf8");
    fs.rmSync(path.join(repo, "sub", "inner.txt"));
    fs.writeFileSync(path.join(repo, "staged_new.txt"), "staged-content\n", "utf8");
    git(repo, ["add", "staged_new.txt"]);
    fs.writeFileSync(path.join(repo, "untracked.txt"), "untracked-content\n", "utf8");

    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));
    const statusBefore = git(repo, ["status", "--porcelain"]);

    // 3. Cold worktree receives the dirty snapshot baseline S.
    coldWt = await createWorktree(repo, coldPath, "brawn/dirty-cold", {
      BRAWN_WORKTREE_WARM_POOL: "0",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    assert.equal(coldWt.source_had_uncommitted_changes, true);
    assert.equal(coldWt.dirty_snapshot_applied, true);
    assert.equal(coldWt.head_commit, headBefore);
    assert.ok(coldWt.base_commit && coldWt.base_commit !== headBefore);
    assert.deepEqual(coldWt.skipped_untracked_files, []);
    assert.equal(fs.readFileSync(path.join(coldWt.worktree_root, "a.txt"), "utf8"), "one\ndirty-unstaged\n");
    assert.equal(fs.existsSync(path.join(coldWt.worktree_root, "sub", "inner.txt")), false);
    assert.equal(fs.readFileSync(path.join(coldWt.worktree_root, "staged_new.txt"), "utf8"), "staged-content\n");
    assert.equal(fs.readFileSync(path.join(coldWt.worktree_root, "untracked.txt"), "utf8"), "untracked-content\n");
    assert.equal(git(coldWt.worktree_root, ["status", "--porcelain"]), "");

    // 4. Warm-pool claimed worktree also receives S cleanly.
    warmClaimWt = await createWorktree(repo, warmClaimPath, "brawn/dirty-warm", {
      BRAWN_WORKTREE_WARM_POOL: "1",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    assert.equal(warmClaimWt.source_had_uncommitted_changes, true);
    assert.equal(warmClaimWt.dirty_snapshot_applied, true);
    assert.equal(warmClaimWt.head_commit, headBefore);
    assert.ok(warmClaimWt.base_commit && warmClaimWt.base_commit !== headBefore);
    assert.equal(fs.readFileSync(path.join(warmClaimWt.worktree_root, "a.txt"), "utf8"), "one\ndirty-unstaged\n");
    assert.equal(fs.existsSync(path.join(warmClaimWt.worktree_root, "sub", "inner.txt")), false);
    assert.equal(fs.readFileSync(path.join(warmClaimWt.worktree_root, "staged_new.txt"), "utf8"), "staged-content\n");
    assert.equal(fs.readFileSync(path.join(warmClaimWt.worktree_root, "untracked.txt"), "utf8"), "untracked-content\n");
    assert.equal(git(warmClaimWt.worktree_root, ["status", "--porcelain"]), "");

    // 5. Primary repo HEAD, .git/index, and working-tree status are untouched.
    assert.equal(git(repo, ["rev-parse", "HEAD"]), headBefore);
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);
    assert.equal(git(repo, ["status", "--porcelain"]), statusBefore);
  } finally {
    await clearWarmWorktreePool();
    if (warmClaimWt) await removeWorktree(warmClaimWt.repo_root, warmClaimWt.worktree_root, warmClaimWt.branch);
    if (warmSeedWt) await removeWorktree(warmSeedWt.repo_root, warmSeedWt.worktree_root, warmSeedWt.branch);
    if (coldWt) await removeWorktree(coldWt.repo_root, coldWt.worktree_root, coldWt.branch);
    cleanup(repo, worktreeParent);
  }
});

test("dirty snapshot baseline keeps listWorktreeChangedPaths and getDiffSummary scoped to net worker changes", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-netonly-");
  const worktreePath = path.join(worktreeParent, "wt");
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    // Pre-existing dirty tracked + untracked files in primary repo.
    fs.writeFileSync(path.join(repo, "a.txt"), "one\npreexisting-dirty\n", "utf8");
    fs.writeFileSync(path.join(repo, "pre_untracked.txt"), "pre-untracked\n", "utf8");

    created = await createWorktree(repo, worktreePath, "brawn/net-only");
    assert.equal(created.dirty_snapshot_applied, true);

    // Before worker makes any edits, changed paths and diff summary must be empty.
    assert.deepEqual(await listWorktreeChangedPaths(created.worktree_root, created.base_commit), []);
    const emptySummary = await getDiffSummary(created.worktree_root, true, 250, 0, created.base_commit);
    assert.equal(emptySummary.changed_files_total, 0);
    assert.equal((emptySummary.diff ?? "").trim(), "");

    // Worker edits only sub/inner.txt and creates worker_only.txt.
    fs.writeFileSync(path.join(created.worktree_root, "sub", "inner.txt"), "inner\nworker-edit\n", "utf8");
    fs.writeFileSync(path.join(created.worktree_root, "worker_only.txt"), "new-worker-file\n", "utf8");

    const changedPaths = await listWorktreeChangedPaths(created.worktree_root, created.base_commit);
    assert.deepEqual(changedPaths, ["sub/inner.txt", "worker_only.txt"]);

    const summary = await getDiffSummary(created.worktree_root, true, 250, 0, created.base_commit);
    assert.deepEqual(summary.changed_files.sort(), ["sub/inner.txt", "worker_only.txt"]);
    assert.equal(summary.changed_files.includes("a.txt"), false);
    assert.equal(summary.changed_files.includes("pre_untracked.txt"), false);
    assert.match(summary.diff ?? "", /\+worker-edit/);
    assert.doesNotMatch(summary.diff ?? "", /preexisting-dirty/);
  } finally {
    if (created) await removeWorktree(created.repo_root, created.worktree_root, created.branch);
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo merges concurrent non-overlapping edits on the same unstaged dirty file via 3-way fallback", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-3way-ok-");
  const worktreePath = path.join(worktreeParent, "wt");
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    const initialLines = Array.from({ length: 10 }, (_, idx) => `line-${idx + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "shared.txt"), initialLines, "utf8");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-q", "-m", "add shared.txt"]);

    // Pre-existing unstaged dirty edit on line 1 before worktree creation.
    const dirtyBase = initialLines.replace("line-1", "line-1-preexisting-dirty");
    fs.writeFileSync(path.join(repo, "shared.txt"), dirtyBase, "utf8");

    created = await createWorktree(repo, worktreePath, "brawn/3way-clean");
    assert.equal(created.dirty_snapshot_applied, true);

    // Worker edits line 8, adds a new file, and deletes sub/inner.txt.
    const workerVersion = dirtyBase.replace("line-8", "line-8-worker");
    fs.writeFileSync(path.join(created.worktree_root, "shared.txt"), workerVersion, "utf8");
    fs.writeFileSync(path.join(created.worktree_root, "added.txt"), "added-by-worker\n", "utf8");
    fs.rmSync(path.join(created.worktree_root, "sub", "inner.txt"));

    // User makes a concurrent unstaged edit on line 6 (within 3-line patch context of line 8,
    // so `git apply --check` fails and the index-free 3-way fallback must merge it).
    const concurrentUserVersion = dirtyBase.replace("line-6", "line-6-user-concurrent");
    fs.writeFileSync(path.join(repo, "shared.txt"), concurrentUserVersion, "utf8");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));

    const applied = await applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));

    const merged = fs.readFileSync(path.join(repo, "shared.txt"), "utf8");
    assert.ok(merged.includes("line-1-preexisting-dirty"));
    assert.ok(merged.includes("line-6-user-concurrent"));
    assert.ok(merged.includes("line-8-worker"));
    assert.equal(merged.includes("<<<<<<<"), false);
    assert.equal(fs.readFileSync(path.join(repo, "added.txt"), "utf8"), "added-by-worker\n");
    assert.equal(fs.existsSync(path.join(repo, "sub", "inner.txt")), false);
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);
  } finally {
    if (created) await removeWorktree(created.repo_root, created.worktree_root, created.branch);
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo fails closed on overlapping 3-way or modify/delete conflicts with zero markers or partial writes", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-3way-conflict-");
  const wtOverlapPath = path.join(worktreeParent, "wt-overlap");
  const wtModDelPath = path.join(worktreeParent, "wt-moddel");
  let wtOverlap: Awaited<ReturnType<typeof createWorktree>> | null = null;
  let wtModDel: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    const initialLines = Array.from({ length: 8 }, (_, idx) => `row-${idx + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "shared.txt"), initialLines, "utf8");
    git(repo, ["add", "shared.txt"]);
    git(repo, ["commit", "-q", "-m", "add shared.txt"]);

    // 1. Overlapping same-line concurrent edit on unstaged dirty file.
    const dirtyBase = initialLines.replace("row-1", "row-1-dirty");
    fs.writeFileSync(path.join(repo, "shared.txt"), dirtyBase, "utf8");
    wtOverlap = await createWorktree(repo, wtOverlapPath, "brawn/3way-overlap");

    fs.writeFileSync(
      path.join(wtOverlap.worktree_root, "shared.txt"),
      dirtyBase.replace("row-5", "row-5-worker"),
      "utf8",
    );
    fs.writeFileSync(path.join(wtOverlap.worktree_root, "collateral.txt"), "must-not-write\n", "utf8");

    const userContent = dirtyBase.replace("row-5", "row-5-user-wins");
    fs.writeFileSync(path.join(repo, "shared.txt"), userContent, "utf8");
    const indexBefore = fs.readFileSync(path.join(repo, ".git", "index"));

    const overlapRes = await applyWorktreeToRepo(wtOverlap.worktree_root, repo, wtOverlap.base_commit);
    assert.equal(overlapRes.applied, false);
    assert.match(String(overlapRes.error), /shared\.txt/);
    assert.match(String(overlapRes.details), /shared\.txt/);
    assert.equal(fs.readFileSync(path.join(repo, "shared.txt"), "utf8"), userContent);
    assert.equal(fs.readFileSync(path.join(repo, "shared.txt"), "utf8").includes("<<<<<<<"), false);
    assert.equal(fs.existsSync(path.join(repo, "collateral.txt")), false);
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);

    // 2. Modify/delete conflict also fails closed without partial writes.
    wtModDel = await createWorktree(repo, wtModDelPath, "brawn/3way-moddel");
    fs.rmSync(path.join(wtModDel.worktree_root, "a.txt"));
    fs.writeFileSync(path.join(wtModDel.worktree_root, "collateral2.txt"), "must-not-write\n", "utf8");
    fs.writeFileSync(path.join(repo, "a.txt"), "user-modified-while-worker-deleted\n", "utf8");

    const modDelRes = await applyWorktreeToRepo(wtModDel.worktree_root, repo, wtModDel.base_commit);
    assert.equal(modDelRes.applied, false);
    assert.match(String(modDelRes.error), /a\.txt/);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "user-modified-while-worker-deleted\n");
    assert.equal(fs.existsSync(path.join(repo, "collateral2.txt")), false);
    assert.deepEqual(fs.readFileSync(path.join(repo, ".git", "index")), indexBefore);
  } finally {
    if (wtModDel) await removeWorktree(wtModDel.repo_root, wtModDel.worktree_root, wtModDel.branch);
    if (wtOverlap) await removeWorktree(wtOverlap.repo_root, wtOverlap.worktree_root, wtOverlap.branch);
    cleanup(repo, worktreeParent);
  }
});

test("createWorktree skips oversized untracked files and broken symlinks safely, and dispatchTask warns only when needed", async () => {
  const root = tmpDir("brawn-wt-oversized-");
  const repo = path.join(root, "repo");
  const stateDir = path.join(root, "state");
  const wtDirectPath = path.join(root, "wt-direct");
  let directWt: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    fs.mkdirSync(repo, { recursive: true });
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "tests@brawn.local"]);
    git(repo, ["config", "user.name", "Brawn Tests"]);
    git(repo, ["config", "core.autocrlf", "false"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "base\n", "utf8");
    git(repo, ["add", "a.txt"]);
    git(repo, ["commit", "-q", "-m", "init"]);

    // 1. Normal dirty edit: dispatchTask succeeds with NO false HEAD warning.
    fs.writeFileSync(path.join(repo, "a.txt"), "base\nlocal-dirty\n", "utf8");
    const manager = new JobManager(stateDir, {
      env: { PATH: process.env.PATH, BRAWN_WORKTREE_WARM_POOL: "0", BRAWN_WORKTREE_WARMUP: "0" },
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    const cleanWarnJob = await manager.dispatchTask({
      executor: "codex",
      prompt: "noop",
      cwd: repo,
      useWorktree: true,
    });
    assert.equal(cleanWarnJob.warning, undefined);
    await manager.waitOrPoll([String(cleanWarnJob.job_id)], 10);
    await manager.manageJob("cleanup_worktree", String(cleanWarnJob.job_id));

    // 2. Oversized (> 2 MiB) untracked file and broken symlink are skipped safely and reported.
    fs.writeFileSync(path.join(repo, "huge.bin"), Buffer.alloc(2 * 1024 * 1024 + 1, 0x61));
    fs.symlinkSync("does-not-exist-target", path.join(repo, "broken.link"));

    directWt = await createWorktree(repo, wtDirectPath, "brawn/oversized-skip");
    assert.equal(directWt.source_had_uncommitted_changes, true);
    assert.equal(directWt.dirty_snapshot_applied, true);
    assert.ok(directWt.skipped_untracked_files.includes("huge.bin"));
    assert.ok(directWt.skipped_untracked_files.includes("broken.link"));
    assert.equal(fs.existsSync(path.join(directWt.worktree_root, "huge.bin")), false);
    assert.equal(fs.existsSync(path.join(directWt.worktree_root, "broken.link")), false);
    assert.equal(fs.readFileSync(path.join(directWt.worktree_root, "a.txt"), "utf8"), "base\nlocal-dirty\n");

    const skippedWarnJob = await manager.dispatchTask({
      executor: "codex",
      prompt: "noop",
      cwd: repo,
      useWorktree: true,
    });
    assert.match(String(skippedWarnJob.warning), /Skipped 2 untracked file\(s\)/);
    assert.match(String(skippedWarnJob.warning), /huge\.bin/);
    assert.doesNotMatch(String(skippedWarnJob.warning), /without those uncommitted edits/);
    await manager.waitOrPoll([String(skippedWarnJob.job_id)], 10);
    await manager.manageJob("cleanup_worktree", String(skippedWarnJob.job_id));
  } finally {
    if (directWt) await removeWorktree(directWt.repo_root, directWt.worktree_root, directWt.branch);
    cleanup(root);
  }
});

test("applyWorktreeToRepo 3-way fallback handles core.autocrlf=true CRLF checkouts without false conflicts and fails closed on true conflicts", async () => {
  const repo = tmpDir("brawn-git-autocrlf-");
  const worktreeParent = tmpDir("brawn-wt-autocrlf-");
  const wtCleanPath = path.join(worktreeParent, "wt-clean");
  const wtConflictPath = path.join(worktreeParent, "wt-conflict");
  let wtClean: Awaited<ReturnType<typeof createWorktree>> | null = null;
  let wtConflict: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "tests@brawn.local"]);
    git(repo, ["config", "user.name", "Brawn Tests"]);
    git(repo, ["config", "core.autocrlf", "true"]);

    const lfLines = Array.from({ length: 10 }, (_, idx) => `line-${idx + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "shared.txt"), lfLines, "utf8");
    fs.writeFileSync(path.join(repo, "to_delete.txt"), "alpha\nbeta\n", "utf8");
    fs.writeFileSync(path.join(repo, "other_crlf.txt"), "k1\nk2\n", "utf8");
    fs.writeFileSync(path.join(repo, "other_lf.txt"), "m1\nm2\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init lf blobs"]);

    // Force a fresh core.autocrlf=true checkout so working tree has CRLF while git blobs stay LF.
    git(repo, ["rm", "--cached", "-r", "-q", "."]);
    git(repo, ["reset", "--hard", "-q", "HEAD"]);

    const blobShared = execFileSync("git", ["cat-file", "blob", "HEAD:shared.txt"], { cwd: repo });
    assert.equal(blobShared.includes(Buffer.from("\r\n")), false, "git blob must be stored as LF");
    const diskShared = fs.readFileSync(path.join(repo, "shared.txt"));
    assert.equal(diskShared.includes(Buffer.from("\r\n")), true, "autocrlf=true checkout must use CRLF");
    assert.equal(
      fs.readFileSync(path.join(repo, "to_delete.txt")).includes(Buffer.from("\r\n")),
      true,
    );

    // 1. Non-overlapping concurrent edits on CRLF shared.txt + unchanged CRLF deletion & updates.
    wtClean = await createWorktree(repo, wtCleanPath, "brawn/autocrlf-clean", {
      BRAWN_WORKTREE_WARM_POOL: "0",
      BRAWN_WORKTREE_WARMUP: "0",
    });
    const wtShared = fs.readFileSync(path.join(wtClean.worktree_root, "shared.txt"), "utf8");
    assert.ok(wtShared.includes("\r\n"), "worktree checkout must also use CRLF");

    // Worker edits line 8 (CRLF), deletes unchanged CRLF to_delete.txt, edits other_crlf.txt (CRLF),
    // and edits other_lf.txt with LF (testing CRLF preservation on unchanged CRLF target).
    fs.writeFileSync(
      path.join(wtClean.worktree_root, "shared.txt"),
      wtShared.replace("line-8", "line-8-worker"),
      "utf8",
    );
    fs.rmSync(path.join(wtClean.worktree_root, "to_delete.txt"));
    fs.writeFileSync(path.join(wtClean.worktree_root, "other_crlf.txt"), "k1\r\nk2-worker\r\n", "utf8");
    fs.writeFileSync(path.join(wtClean.worktree_root, "other_lf.txt"), "m1\nm2-worker\n", "utf8");

    // Concurrent edit on line 6 (within 3-line patch context of line 8) forces 3-way fallback.
    fs.writeFileSync(
      path.join(repo, "shared.txt"),
      diskShared.toString("utf8").replace("line-6", "line-6-user"),
      "utf8",
    );

    const applied = await applyWorktreeToRepo(wtClean.worktree_root, repo, wtClean.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));

    const mergedShared = fs.readFileSync(path.join(repo, "shared.txt"), "utf8");
    assert.ok(mergedShared.includes("line-6-user"));
    assert.ok(mergedShared.includes("line-8-worker"));
    assert.equal(mergedShared.includes("<<<<<<<"), false);
    assert.ok(mergedShared.includes("\r\n"), "merged file must preserve CRLF endings");
    assert.equal(mergedShared.replace(/\r\n/g, "").includes("\n"), false, "no stray bare LF in merged CRLF file");
    assert.equal(fs.existsSync(path.join(repo, "to_delete.txt")), false, "unchanged CRLF file must equal LF base and delete cleanly");
    assert.equal(fs.readFileSync(path.join(repo, "other_crlf.txt"), "utf8"), "k1\r\nk2-worker\r\n");
    assert.equal(fs.readFileSync(path.join(repo, "other_lf.txt"), "utf8"), "m1\r\nm2-worker\r\n");

    // 2. True same-line conflict on CRLF files must still fail closed with zero markers or partial writes.
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "checkpoint crlf merge"]);
    wtConflict = await createWorktree(repo, wtConflictPath, "brawn/autocrlf-conflict", {
      BRAWN_WORKTREE_WARM_POOL: "0",
      BRAWN_WORKTREE_WARMUP: "0",
    });

    const conflictBaseDisk = fs.readFileSync(path.join(repo, "shared.txt"), "utf8");
    fs.writeFileSync(
      path.join(wtConflict.worktree_root, "shared.txt"),
      conflictBaseDisk.replace("line-4", "line-4-worker-conflict"),
      "utf8",
    );
    fs.writeFileSync(path.join(wtConflict.worktree_root, "collateral.txt"), "must-not-land\r\n", "utf8");

    const userWins = conflictBaseDisk.replace("line-4", "line-4-user-conflict");
    fs.writeFileSync(path.join(repo, "shared.txt"), userWins, "utf8");

    const conflictRes = await applyWorktreeToRepo(wtConflict.worktree_root, repo, wtConflict.base_commit);
    assert.equal(conflictRes.applied, false);
    assert.match(String(conflictRes.error), /shared\.txt/);
    const afterConflict = fs.readFileSync(path.join(repo, "shared.txt"), "utf8");
    assert.equal(afterConflict, userWins);
    assert.equal(afterConflict.includes("<<<<<<<"), false);
    assert.equal(fs.existsSync(path.join(repo, "collateral.txt")), false);
  } finally {
    if (wtConflict) await removeWorktree(wtConflict.repo_root, wtConflict.worktree_root, wtConflict.branch);
    if (wtClean) await removeWorktree(wtClean.repo_root, wtClean.worktree_root, wtClean.branch);
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo 3-way fallback preserves intentional mixed EOLs and converges EOL-equivalent add/add files", async () => {
  const repo = tmpDir("brawn-git-mixed-eol-");
  const worktreeParent = tmpDir("brawn-wt-mixed-eol-");
  const wtPath = path.join(worktreeParent, "wt");
  let wt: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "tests@brawn.local"]);
    git(repo, ["config", "user.name", "Brawn Tests"]);
    git(repo, ["config", "core.autocrlf", "true"]);

    const lfLines = Array.from({ length: 10 }, (_, idx) => `line-${idx + 1}`).join("\n") + "\n";
    fs.writeFileSync(path.join(repo, "shared.txt"), lfLines, "utf8");
    fs.writeFileSync(path.join(repo, "mixed.txt"), "x\ny\nz\n", "utf8");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-q", "-m", "init lf"]);

    git(repo, ["rm", "--cached", "-r", "-q", "."]);
    git(repo, ["reset", "--hard", "-q", "HEAD"]);

    wt = await createWorktree(repo, wtPath, "brawn/mixed-eol", {
      BRAWN_WORKTREE_WARM_POOL: "0",
      BRAWN_WORKTREE_WARMUP: "0",
    });

    // Worker edits line 8 of shared.txt (CRLF), writes intentional mixed EOLs to mixed.txt,
    // and adds a new file with LF endings.
    const wtShared = fs.readFileSync(path.join(wt.worktree_root, "shared.txt"), "utf8");
    fs.writeFileSync(
      path.join(wt.worktree_root, "shared.txt"),
      wtShared.replace("line-8", "line-8-worker"),
      "utf8",
    );
    fs.writeFileSync(path.join(wt.worktree_root, "mixed.txt"), "a\r\nb\nc\n", "utf8");
    fs.writeFileSync(path.join(wt.worktree_root, "added_same.txt"), "hello\nworld\n", "utf8");

    // Target repo edits line 6 of shared.txt (forces 3-way fallback) and adds the same new file with CRLF.
    const repoShared = fs.readFileSync(path.join(repo, "shared.txt"), "utf8");
    fs.writeFileSync(
      path.join(repo, "shared.txt"),
      repoShared.replace("line-6", "line-6-user"),
      "utf8",
    );
    fs.writeFileSync(path.join(repo, "added_same.txt"), "hello\r\nworld\r\n", "utf8");

    const applied = await applyWorktreeToRepo(wt.worktree_root, repo, wt.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(
      fs.readFileSync(path.join(repo, "mixed.txt"), "utf8"),
      "a\r\nb\nc\n",
      "intentional mixed EOLs must be preserved verbatim",
    );
    assert.equal(
      fs.readFileSync(path.join(repo, "added_same.txt"), "utf8"),
      "hello\r\nworld\r\n",
      "EOL-equivalent add/add files must converge cleanly keeping ours",
    );
  } finally {
    if (wt) await removeWorktree(wt.repo_root, wt.worktree_root, wt.branch);
    cleanup(repo, worktreeParent);
  }
});

test("git_ops ignores ambient GIT_* repo/diff override env vars during worktree, snapshot, diff, and merge", async () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-ambient-git-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/ambient-git-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const poisonedKeys = [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_EXTERNAL_DIFF",
    "GIT_PAGER",
  ] as const;
  const savedEnv = new Map<string, string | undefined>(
    poisonedKeys.map((key) => [key, process.env[key]]),
  );
  let created: Awaited<ReturnType<typeof createWorktree>> | null = null;
  try {
    // Seed an uncommitted edit so createWorktree exercises captureDirtyWorkspaceSnapshot.
    fs.writeFileSync(path.join(repo, "a.txt"), "one\npre-dirty\n", "utf8");

    const bogusRoot = path.join(worktreeParent, "nonexistent-bogus-git");
    process.env.GIT_DIR = path.join(bogusRoot, ".git");
    process.env.GIT_WORK_TREE = bogusRoot;
    process.env.GIT_INDEX_FILE = path.join(bogusRoot, "bogus-index");
    process.env.GIT_EXTERNAL_DIFF = path.join(bogusRoot, "false-ext-diff");
    process.env.GIT_PAGER = path.join(bogusRoot, "bogus-pager");

    created = await createWorktree(repo, worktreePath, branch);
    assert.equal(created.dirty_snapshot_applied, true);
    assert.equal(
      fs.readFileSync(path.join(created.worktree_root, "a.txt"), "utf8"),
      "one\npre-dirty\n",
    );

    const baselineTree = await captureWorkspaceTree(created.worktree_root);
    assert.ok(baselineTree);

    fs.appendFileSync(path.join(created.worktree_root, "a.txt"), "worker-line\n", "utf8");
    fs.writeFileSync(path.join(created.worktree_root, "added.txt"), "brand-new\n", "utf8");

    const summary = await getDiffSummary(created.worktree_root, true, 250, 0, created.base_commit);
    assert.equal(summary.is_git_repo, true);
    assert.equal(summary.changed_files_total, 2);
    assert.ok(summary.changed_files.includes("a.txt"));
    assert.ok(summary.changed_files.includes("added.txt"));
    assert.match(summary.diff ?? "", /\+worker-line/);

    const applied = await applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(
      fs.readFileSync(path.join(repo, "a.txt"), "utf8"),
      "one\npre-dirty\nworker-line\n",
    );
    assert.equal(fs.readFileSync(path.join(repo, "added.txt"), "utf8"), "brand-new\n");

    const removed = await removeWorktree(created.repo_root, created.worktree_root, created.branch);
    assert.equal(removed.cleaned, true, JSON.stringify(removed));
    created = null;
  } finally {
    for (const [key, value] of savedEnv) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    if (created) {
      await removeWorktree(created.repo_root, created.worktree_root, created.branch);
    }
    cleanup(repo, worktreeParent);
  }
});
})();
