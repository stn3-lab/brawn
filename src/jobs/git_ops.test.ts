import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  atomicWriteJson,
  fileStatSig,
  formatCommaInt,
  formatLocalIso,
  isPidAlive,
  parseIsoTimestamp,
  roundHalfEven,
  safeRealpath,
  shlexSplit,
} from "../shared/utils";
import * as git_ops from "./git_ops";
import {
  applyWorktreeToRepo,
  createWorktree,
  getDiffSummary,
  invalidateDiffCache,
  removeWorktree,
} from "./git_ops";
import {
  classifyDshEvents,
  scanDshResult,
} from "./dsh";
import { inferOutcomeFromLog } from "../telemetry/outcome";
import * as stream_parser from "../telemetry/stream_parser";
import {
  MODEL_SCAN_BYTES,
  extractModel,
  modelProvider,
  normalizeModelName,
  orbState,
  orbStatusText,
  parseStdout,
  parseText,
  summarizeActivity,
  unwrapCommand,
  vendor,
} from "../telemetry/stream_parser";
import {
  cleanup,
  initRepo,
} from "../../tests/helpers/serverHarness";
import { jsonl } from "../../tests/helpers/fakeCli";

(() => {
type Dict = Record<string, any>;

function jsonl(...events: Dict[]): string {
  return events.map((event) => JSON.stringify(event)).join("\n");
}

function tmpDir(prefix = "brawn-util-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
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

test("git_ops creates a worktree with subdirectory offset and cleans it up", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let repoRoot: string | null = null;
  try {
    const created = createWorktree(path.join(repo, "sub"), worktreePath, branch);
    repoRoot = created.repo_root;
    assert.equal(created.branch, branch);
    assert.equal(created.repo_root, safeRealpath(repo));
    assert.equal(created.effective_cwd, safeRealpath(path.join(worktreePath, "sub")));
    assert.equal(created.source_had_uncommitted_changes, false);
    assert.ok(fs.existsSync(path.join(worktreePath, "sub", "inner.txt")));

    const removed = removeWorktree(created.repo_root, created.worktree_root, branch);
    assert.equal(removed.cleaned, true);
    assert.equal(fs.existsSync(worktreePath), false);
  } finally {
    if (repoRoot) {
      spawnSync("git", ["worktree", "prune"], { cwd: repoRoot });
    }
    cleanup(repo, worktreeParent);
  }
});

test("git_ops applies worktree changes (including untracked) back to the repo", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/test-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: ReturnType<typeof createWorktree> | null = null;
  try {
    created = createWorktree(repo, worktreePath, branch);
    fs.appendFileSync(path.join(worktreePath, "a.txt"), "two\n");
    fs.writeFileSync(path.join(worktreePath, "new.txt"), "brand new\n", "utf8");

    const summary = getDiffSummary(worktreePath, true);
    assert.equal(summary.is_git_repo, true);
    assert.equal(summary.changed_files_total, 2);
    assert.equal(summary.diff_truncated, false);
    assert.ok(summary.diff?.includes("+two"));

    const applied = applyWorktreeToRepo(worktreePath, repo);
    assert.equal(applied.applied, true);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "one\ntwo\n");
    assert.equal(fs.readFileSync(path.join(repo, "new.txt"), "utf8"), "brand new\n");
    assert.ok(applied.changed_files?.some((line) => line.includes("a.txt")));
    assert.ok(applied.changed_files?.some((line) => line.includes("new.txt")));
  } finally {
    if (created) {
      removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});

test("createWorktree rejects an unborn HEAD with an actionable error", () => {
  const repo = tmpDir("brawn-git-unborn-");
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  try {
    git(repo, ["init", "-q"]);
    fs.writeFileSync(path.join(repo, "first.txt"), "first\n", "utf8");
    assert.throws(
      () => createWorktree(repo, worktreePath, "brawn/unborn"),
      /no commits yet|unborn HEAD/i,
    );
    assert.equal(fs.existsSync(worktreePath), false);
  } finally {
    cleanup(repo, worktreeParent);
  }
});

test("getDiffSummary handles an unborn HEAD without reporting no changes", () => {
  const repo = tmpDir("brawn-git-unborn-");
  try {
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "tests@brawn.local"]);
    git(repo, ["config", "user.name", "Brawn Tests"]);
    fs.writeFileSync(path.join(repo, "hello.txt"), "hello\nworld\n", "utf8");

    const untracked = getDiffSummary(repo, true);
    assert.equal(untracked.is_git_repo, true);
    assert.equal(untracked.changed_files_total, 1);
    assert.ok(untracked.changed_files.some((line) => line.includes("hello.txt")));
    assert.ok(untracked.diff_stat.length > 0);
    assert.ok(untracked.changed_file_stats?.some((stat) => stat.path === "hello.txt"));

    git(repo, ["add", "hello.txt"]);
    const staged = getDiffSummary(repo, true);
    assert.equal(staged.is_git_repo, true);
    assert.ok(staged.changed_files.some((line) => line.includes("hello.txt")));
    assert.match(staged.diff_stat, /hello\.txt/);
    assert.ok(String(staged.diff).includes("+hello"));
  } finally {
    cleanup(repo);
  }
});

test("removeWorktree reports branch cleanup failures honestly", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/honest-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    const created = createWorktree(repo, worktreePath, branch);
    const removed = removeWorktree(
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

test("removeWorktree reports a failed git worktree removal", () => {
  const repo = initRepo();
  const plainDir = tmpDir("brawn-not-a-worktree-");
  try {
    const removed = removeWorktree(repo, plainDir, null);
    assert.equal(removed.cleaned, false);
    assert.ok(removed.messages.some((message) => /Worktree remove failed/.test(message)));
    assert.equal(fs.existsSync(plainDir), false);
  } finally {
    cleanup(repo, plainDir);
  }
});

test("getDiffSummary reports non-repos", () => {
  const dir = tmpDir();
  try {
    assert.deepEqual(getDiffSummary(dir), { is_git_repo: false, changed_files: [], diff_stat: "" });
  } finally {
    cleanup(dir);
  }
});

// ---------------------------------------------------------------------------
// stream_parser
// ---------------------------------------------------------------------------

test("invalidateDiffCache refreshes a diff cached while a job was running", () => {
  const repo = initRepo();
  try {
    const primed = getDiffSummary(repo, false, 250, 60_000);
    assert.deepEqual(primed.changed_file_stats ?? [], []);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\ntwo\n", "utf8");
    const stale = getDiffSummary(repo, false, 250, 60_000);
    assert.deepEqual(stale.changed_file_stats ?? [], []);

    invalidateDiffCache(repo);
    const fresh = getDiffSummary(repo, false, 250, 60_000);
    assert.equal(fresh.changed_file_stats?.[0]?.path, "a.txt");
    assert.equal(fresh.changed_file_stats?.[0]?.additions, 1);
  } finally {
    cleanup(repo);
  }
});

test("getDiffSummary honours its cache TTL", () => {
  const dir = tmpDir();
  try {
    const repo = path.join(dir, "repo");
    fs.mkdirSync(repo);
    git(repo, ["init", "-q"]);
    git(repo, ["config", "user.email", "t@example.com"]);
    git(repo, ["config", "user.name", "t"]);
    fs.writeFileSync(path.join(repo, "a.txt"), "one\n");
    git(repo, ["add", "."]);
    git(repo, ["commit", "-qm", "init"]);

    const cached = getDiffSummary(repo, false, 250, 60_000);
    assert.equal(cached.changed_files_total, 0);

    fs.writeFileSync(path.join(repo, "a.txt"), "two\n");
    const stillCached = getDiffSummary(repo, false, 250, 60_000);
    assert.equal(stillCached.changed_files_total, 0);

    const fresh = getDiffSummary(repo, false, 250, 0);
    assert.equal(fresh.changed_files_total, 1);
    assert.ok(fresh.changed_files[0].includes("a.txt"));
  } finally {
    cleanup(dir);
  }
});

test("applyWorktreeToRepo preserves tracked symlinks without dereferencing", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-symlink-wt-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/symlink-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  try {
    fs.symlinkSync("a.txt", path.join(repo, "link_a.txt"));
    git(repo, ["add", "link_a.txt"]);
    git(repo, ["commit", "-qm", "add symlink"]);

    const created = createWorktree(repo, worktreePath, branch);
    fs.writeFileSync(path.join(created.worktree_root, "a.txt"), "updated\n", "utf8");
    const applied = applyWorktreeToRepo(created.worktree_root, created.repo_root);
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

test("applyWorktreeToRepo includes worker-committed edits when base_commit is recorded", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-commit-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/committed-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: ReturnType<typeof createWorktree> | null = null;
  try {
    created = createWorktree(repo, worktreePath, branch);
    assert.ok(created.base_commit && /^[0-9a-f]{40,64}$/i.test(created.base_commit));

    fs.writeFileSync(path.join(created.worktree_root, "a.txt"), "committed-edit\n", "utf8");
    fs.writeFileSync(path.join(created.worktree_root, "committed-new.txt"), "new-commit\n", "utf8");
    git(created.worktree_root, ["add", "-A"]);
    git(created.worktree_root, ["commit", "-q", "-m", "worker commit"]);

    const summary = getDiffSummary(created.worktree_root, true, 250, 0, created.base_commit);
    assert.equal(summary.is_git_repo, true);
    assert.ok(summary.changed_files.includes("a.txt"));
    assert.ok(summary.changed_files.includes("committed-new.txt"));
    assert.match(summary.diff ?? "", /\+committed-edit/);

    const applied = applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "committed-edit\n");
    assert.equal(fs.readFileSync(path.join(repo, "committed-new.txt"), "utf8"), "new-commit\n");
  } finally {
    if (created) {
      removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo leaves target repo untouched on merge conflict and handles parallel conflicting worktrees", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-conflict-");
  const wt1Path = path.join(worktreeParent, "wt1");
  const wt2Path = path.join(worktreeParent, "wt2");
  const suffix = `${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  const branch1 = `brawn/conflict-1-${suffix}`;
  const branch2 = `brawn/conflict-2-${suffix}`;
  let wt1: ReturnType<typeof createWorktree> | null = null;
  let wt2: ReturnType<typeof createWorktree> | null = null;
  try {
    wt1 = createWorktree(repo, wt1Path, branch1);
    wt2 = createWorktree(repo, wt2Path, branch2);

    fs.writeFileSync(path.join(wt1.worktree_root, "a.txt"), "winner-edit\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktree_root, "a.txt"), "conflicting-edit\n", "utf8");
    fs.writeFileSync(path.join(wt2.worktree_root, "collateral.txt"), "must-not-land\n", "utf8");

    const first = applyWorktreeToRepo(wt1.worktree_root, repo, wt1.base_commit);
    assert.equal(first.applied, true);
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "winner-edit\n");

    const second = applyWorktreeToRepo(wt2.worktree_root, repo, wt2.base_commit);
    assert.equal(second.applied, false);
    assert.match(String(second.error), /git apply --check; target repo left untouched/);
    // Target repo remains untouched: winner's edit stays intact and collateral file is NOT created.
    assert.equal(fs.readFileSync(path.join(repo, "a.txt"), "utf8"), "winner-edit\n");
    assert.equal(fs.existsSync(path.join(repo, "collateral.txt")), false);
  } finally {
    if (wt1) removeWorktree(wt1.repo_root, wt1.worktree_root, branch1);
    if (wt2) removeWorktree(wt2.repo_root, wt2.worktree_root, branch2);
    cleanup(repo, worktreeParent);
  }
});

test("applyWorktreeToRepo applies binary files and file deletions accurately", () => {
  const repo = initRepo();
  const worktreeParent = tmpDir("brawn-wt-bindel-");
  const worktreePath = path.join(worktreeParent, "wt");
  const branch = `brawn/bindel-${Date.now()}-${Math.floor(Math.random() * 1e6)}`;
  let created: ReturnType<typeof createWorktree> | null = null;
  try {
    created = createWorktree(repo, worktreePath, branch);
    const binaryPayload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0x00, 0x7f]);
    fs.writeFileSync(path.join(created.worktree_root, "icon.bin"), binaryPayload);
    fs.rmSync(path.join(created.worktree_root, "sub", "inner.txt"));

    const applied = applyWorktreeToRepo(created.worktree_root, repo, created.base_commit);
    assert.equal(applied.applied, true, JSON.stringify(applied));
    assert.deepEqual(fs.readFileSync(path.join(repo, "icon.bin")), binaryPayload);
    assert.equal(fs.existsSync(path.join(repo, "sub", "inner.txt")), false);
  } finally {
    if (created) {
      removeWorktree(created.repo_root, created.worktree_root, branch);
    }
    cleanup(repo, worktreeParent);
  }
});
})();
