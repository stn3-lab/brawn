import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  clearWarmWorktreePool,
  createWorktree,
  isWarmWorktreePoolEnabled,
  removeWorktree,
  waitForWarmPoolIdle,
  WARM_POOL_DIR_PREFIX,
} from "./git_ops";
import {
  DEFAULT_WARMUP_DEP_DIRS,
  warmupWorktree,
} from "./worktree_warmup";

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

function initTestRepo(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: dir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: dir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
  fs.writeFileSync(path.join(dir, ".gitignore"), ".env\n.env.local\nnode_modules/\n");
  fs.writeFileSync(path.join(dir, "index.ts"), "export const ok = true;\n");
  execFileSync("git", ["add", ".gitignore", "index.ts"], { cwd: dir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });
}

describe("worktree_warmup", () => {
  test("copies gitignored .env files and warms gitignored node_modules without dirtying git status", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-"));
    try {
      const repo = path.join(root, "repo");
      const wt = path.join(root, "wt", "job-1");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "API_TOKEN=secret-123\n");
      fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");

      const created = await createWorktree(repo, wt, "brawn/warmup-1", {
        BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1",
      });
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

      await removeWorktree(repo, created.worktree_root, created.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips tracked files and respects BRAWN_WORKTREE_WARMUP=0 opt-out", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-optout-"));
    try {
      const repo = path.join(root, "repo");
      const wt = path.join(root, "wt", "job-2");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");

      const created = await createWorktree(repo, wt, "brawn/warmup-2", {
        BRAWN_WORKTREE_WARMUP: "0",
      });
      assert.equal(created.warmup?.enabled, false);
      const disabled = await warmupWorktree(repo, created.worktree_root, {
        env: { BRAWN_WORKTREE_WARMUP: "0" },
      });
      assert.equal(disabled.enabled, false);
      assert.deepEqual(disabled.copied_env_files, []);

      // Not gitignored: warmupWorktree must never copy it even if explicitly listed.
      fs.writeFileSync(path.join(repo, ".env.unignored"), "NOPE=1\n");
      const unignored = await warmupWorktree(repo, created.worktree_root, {
        env: {},
        envFiles: [".env.unignored"],
        depDirs: [],
      });
      assert.deepEqual(unignored.copied_env_files, []);
      assert.equal(fs.existsSync(path.join(created.worktree_root, ".env.unignored")), false);

      await removeWorktree(repo, created.worktree_root, created.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("auto-discovers depth-1 workspace dep dirs (capped at 12) without hardcoded ui/node_modules or symlink escapes", async () => {
    assert.deepEqual([...DEFAULT_WARMUP_DEP_DIRS], ["node_modules", ".venv", "venv"]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-mono-"));
    try {
      const repo = path.join(root, "repo");
      const outside = path.join(root, "outside");
      const wt1 = path.join(root, "wt", "job-mono-1");
      initTestRepo(repo);
      fs.writeFileSync(
        path.join(repo, ".gitignore"),
        ".env\nnode_modules/\n**/node_modules/\n**/.venv/\n!tracked-pkg/node_modules/\n",
      );
      execFileSync("git", ["add", ".gitignore"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "ignore workspace deps"], { cwd: repo });

      // Depth-1 JS & Python subprojects with manifests + gitignored dep dirs.
      fs.mkdirSync(path.join(repo, "frontend", "node_modules", "react"), { recursive: true });
      fs.writeFileSync(path.join(repo, "frontend", "package.json"), '{"name":"frontend"}\n');
      fs.writeFileSync(
        path.join(repo, "frontend", "node_modules", "react", "index.js"),
        "module.exports = 'react';\n",
      );

      fs.mkdirSync(path.join(repo, "backend", ".venv", "bin"), { recursive: true });
      fs.writeFileSync(path.join(repo, "backend", "pyproject.toml"), '[project]\nname = "backend"\n');
      fs.writeFileSync(path.join(repo, "backend", ".venv", "bin", "python"), "#!/bin/sh\n");

      // Folder without package.json or pyproject.toml must NOT be auto-discovered.
      fs.mkdirSync(path.join(repo, "docs", "node_modules", "unused"), { recursive: true });

      // Non-gitignored dep dir must NOT be warmed.
      fs.mkdirSync(path.join(repo, "tracked-pkg", "node_modules", "x"), { recursive: true });
      fs.writeFileSync(path.join(repo, "tracked-pkg", "package.json"), '{"name":"tracked"}\n');

      // Symlink escaping repoRoot must NEVER be followed.
      fs.mkdirSync(path.join(outside, "node_modules", "secret"), { recursive: true });
      fs.writeFileSync(path.join(outside, "package.json"), '{"name":"outside"}\n');
      fs.symlinkSync(outside, path.join(repo, "escaped"), DIR_LINK_TYPE);
      fs.symlinkSync(
        path.join(outside, "node_modules"),
        path.join(repo, "frontend", ".venv"),
        DIR_LINK_TYPE,
      );

      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/mono-1", wt1, "HEAD"], {
        cwd: repo,
      });
      const report = await warmupWorktree(repo, wt1, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      assert.deepEqual(report.warmed_dirs, ["backend/.venv", "frontend/node_modules"]);
      assert.equal(
        fs.readFileSync(path.join(wt1, "frontend", "node_modules", "react", "index.js"), "utf8"),
        "module.exports = 'react';\n",
      );
      assert.equal(fs.existsSync(path.join(wt1, "docs", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "tracked-pkg", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "escaped", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "frontend", ".venv")), false);

      // Cap at 12 auto-discovered dirs when many child packages exist.
      for (let i = 1; i <= 15; i += 1) {
        const pkg = path.join(repo, `pkg-${String(i).padStart(2, "0")}`);
        fs.mkdirSync(path.join(pkg, "node_modules", "m"), { recursive: true });
        fs.writeFileSync(path.join(pkg, "package.json"), `{"name":"pkg-${i}"}\n`);
      }
      const wtCap = path.join(root, "wt", "job-cap");
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/mono-cap", wtCap, "HEAD"], {
        cwd: repo,
      });
      const capReport = await warmupWorktree(repo, wtCap, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      assert.equal(capReport.warmed_dirs.length, 12);

      await removeWorktree(repo, wt1, "brawn/mono-1");
      await removeWorktree(repo, wtCap, "brawn/mono-cap");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("honors BRAWN_WORKTREE_WARMUP_DIRS override for nested monorepo layouts while enforcing gitignore and bounds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-env-"));
    try {
      const repo = path.join(root, "repo");
      const wt1 = path.join(root, "wt", "job-env-1");
      initTestRepo(repo);
      fs.writeFileSync(
        path.join(repo, ".gitignore"),
        ".env\napps/web/node_modules/\nservices/api/.venv/\n",
      );
      execFileSync("git", ["add", ".gitignore"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "ignore nested monorepo deps"], { cwd: repo });

      fs.mkdirSync(path.join(repo, "apps", "web", "node_modules", "next"), { recursive: true });
      fs.writeFileSync(
        path.join(repo, "apps", "web", "node_modules", "next", "index.js"),
        "module.exports = 'next';\n",
      );
      fs.mkdirSync(path.join(repo, "services", "api", ".venv", "lib"), { recursive: true });
      // Exists at depth-1, but env override replaces auto-discovery.
      fs.mkdirSync(path.join(repo, "frontend", "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(repo, "frontend", "package.json"), '{"name":"frontend"}\n');

      const env = {
        BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1",
        BRAWN_WORKTREE_WARMUP_DIRS:
          "apps/web/node_modules, ./services/api/.venv/, ../outside/node_modules",
      };

      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/env-1", wt1, "HEAD"], {
        cwd: repo,
      });
      const report = await warmupWorktree(repo, wt1, { env });
      assert.deepEqual(report.warmed_dirs, ["apps/web/node_modules", "services/api/.venv"]);
      assert.equal(
        fs.readFileSync(path.join(wt1, "apps", "web", "node_modules", "next", "index.js"), "utf8"),
        "module.exports = 'next';\n",
      );
      assert.equal(fs.existsSync(path.join(wt1, "frontend", "node_modules")), false);

      await removeWorktree(repo, wt1, "brawn/env-1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("skips non-CoW mutable dep links by default and removeWorktree never deletes main repo node_modules", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-safety-"));
    try {
      const repo = path.join(root, "repo");
      const wtSafe = path.join(root, "wt", "job-safe");
      const wtLinked = path.join(root, "wt", "job-linked");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "LOCAL=1\n");
      fs.mkdirSync(path.join(repo, "node_modules", "keep-me"), { recursive: true });
      const sentinel = path.join(repo, "node_modules", "keep-me", "index.js");
      fs.writeFileSync(sentinel, "module.exports = 'main-repo';\n");

      // 1. Non-CoW platform without BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK=1 skips mutable link with warning.
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/safe-1", wtSafe, "HEAD"], {
        cwd: repo,
      });
      const skipped = await warmupWorktree(repo, wtSafe, { env: {}, platform: "win32" });
      assert.deepEqual(skipped.copied_env_files, [".env"]);
      assert.deepEqual(skipped.warmed_dirs, []);
      assert.equal(skipped.strategy, "none");
      assert.ok(
        skipped.warnings.some((w) => /BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK=1/.test(w)),
        `expected opt-in warning, got ${JSON.stringify(skipped.warnings)}`,
      );
      assert.equal(fs.existsSync(path.join(wtSafe, "node_modules")), false);

      // 2. Non-CoW opt-in links node_modules with a warning, and removeWorktree NEVER deletes main repo node_modules.
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/linked-1", wtLinked, "HEAD"], {
        cwd: repo,
      });
      const linked = await warmupWorktree(repo, wtLinked, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
        platform: process.platform === "win32" ? "win32" : "freebsd",
      });
      assert.deepEqual(linked.warmed_dirs, ["node_modules"]);
      assert.ok(linked.strategy === "symlink" || linked.strategy === "junction");
      assert.ok(linked.warnings.some((w) => /affect the main repo/.test(w)));
      const linkedStatus = execFileSync("git", ["status", "--porcelain"], {
        cwd: wtLinked,
        encoding: "utf8",
      }).trim();
      assert.equal(linkedStatus, "");

      const removed = await removeWorktree(repo, wtLinked, "brawn/linked-1");
      assert.equal(removed.cleaned, true);
      assert.equal(fs.existsSync(wtLinked), false);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "module.exports = 'main-repo';\n");

      await removeWorktree(repo, wtSafe, "brawn/safe-1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("batches git check-ignore across env files and dependency dirs", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-batch-"));
    const repo = path.join(root, "repo");
    const wt = path.join(root, "wt", "job-batch");
    const tracePath = path.join(root, "git-trace.log");
    const previousTrace = process.env.GIT_TRACE;
    try {
      initTestRepo(repo);
      fs.appendFileSync(path.join(repo, ".gitignore"), ".venv/\n");
      execFileSync("git", ["add", ".gitignore"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "ignore venv"], { cwd: repo });
      fs.writeFileSync(path.join(repo, ".env"), "A=1\n");
      fs.writeFileSync(path.join(repo, ".env.local"), "B=2\n");
      fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
      fs.mkdirSync(path.join(repo, ".venv", "bin"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".venv", "bin", "python"), "#!/bin/sh\n");
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/batch", wt, "HEAD"], {
        cwd: repo,
      });

      process.env.GIT_TRACE = tracePath;
      const report = await warmupWorktree(repo, wt, {
        env: {},
        envFiles: [".env", ".env.local"],
        depDirs: ["node_modules", ".venv"],
      });
      assert.deepEqual(report.copied_env_files, [".env", ".env.local"]);

      const trace = fs.readFileSync(tracePath, "utf8");
      const checkIgnoreCalls = trace
        .split(/\r?\n/)
        .filter((line) => line.includes("check-ignore"));
      assert.equal(checkIgnoreCalls.length, 1, trace);
      assert.match(checkIgnoreCalls[0], /--stdin/);
      assert.match(checkIgnoreCalls[0], /(?:^|\s)-z(?:\s|$)/);
    } finally {
      if (previousTrace === undefined) {
        delete process.env.GIT_TRACE;
      } else {
        process.env.GIT_TRACE = previousTrace;
      }
      await removeWorktree(repo, wt, "brawn/batch").catch(() => {});
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("warm pool claims a clean slot, preserves warm files, and replenishes one background slot", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warm-pool-claim-"));
    const repo = path.join(root, "repo");
    const parent = path.join(root, "wt");
    const wt1 = path.join(parent, "job-1");
    const wt2 = path.join(parent, "job-2");
    let created1: Awaited<ReturnType<typeof createWorktree>> | null = null;
    let created2: Awaited<ReturnType<typeof createWorktree>> | null = null;
    try {
      initTestRepo(repo);
      fs.writeFileSync(path.join(repo, ".env"), "POOL=1\n");
      fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
      fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module.exports = 2;\n");
      const env = {
        BRAWN_WORKTREE_WARM_POOL: "1",
        BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1",
      };
      created1 = await createWorktree(repo, wt1, "brawn/pool-1", env);
      await waitForWarmPoolIdle(created1.repo_root);
      const firstWarmNames = fs
        .readdirSync(parent)
        .filter((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.equal(firstWarmNames.length, 1);
      const warmDir = path.join(parent, firstWarmNames[0]);
      assert.equal(fs.readFileSync(path.join(warmDir, ".env"), "utf8"), "POOL=1\n");
      assert.equal(
        execFileSync("git", ["status", "--porcelain"], { cwd: warmDir, encoding: "utf8" }).trim(),
        "",
      );
      assert.notEqual(
        spawnSync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd: warmDir }).status,
        0,
      );

      // Prove the next createWorktree actually claims this pre-warmed slot:
      // changing the source .env and planting a gitignored marker inside the
      // warm checkout would both be lost if it fell back to a fresh worktree.
      fs.writeFileSync(path.join(repo, ".env"), "POOL=2\n");
      fs.writeFileSync(
        path.join(warmDir, "node_modules", "pkg", "warm-marker.txt"),
        "prewarmed\n",
      );

      fs.appendFileSync(path.join(repo, "index.ts"), "// source dirty is fine\n");
      created2 = await createWorktree(repo, wt2, "brawn/pool-2", env);
      assert.equal(created2.source_had_uncommitted_changes, true);
      assert.equal(created2.dirty_snapshot_applied, true);
      assert.ok(created2.base_commit && created2.base_commit !== created2.head_commit);
      assert.match(
        fs.readFileSync(path.join(created2.worktree_root, "index.ts"), "utf8"),
        /\/\/ source dirty is fine/,
      );
      assert.equal(fs.existsSync(warmDir), false);
      assert.equal(fs.readFileSync(path.join(created2.effective_cwd, ".env"), "utf8"), "POOL=1\n");
      assert.equal(
        fs.readFileSync(path.join(created2.effective_cwd, "node_modules", "pkg", "index.js"), "utf8"),
        "module.exports = 2;\n",
      );
      assert.equal(
        fs.readFileSync(
          path.join(created2.effective_cwd, "node_modules", "pkg", "warm-marker.txt"),
          "utf8",
        ),
        "prewarmed\n",
      );
      assert.equal(
        execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
          cwd: created2.worktree_root,
          encoding: "utf8",
        }).trim(),
        "brawn/pool-2",
      );
      assert.equal(
        execFileSync("git", ["status", "--porcelain"], {
          cwd: created2.worktree_root,
          encoding: "utf8",
        }).trim(),
        "",
      );

      await waitForWarmPoolIdle(created1.repo_root);
      const secondWarmNames = fs
        .readdirSync(parent)
        .filter((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.equal(secondWarmNames.length, 1);
      assert.notEqual(secondWarmNames[0], firstWarmNames[0]);
    } finally {
      await clearWarmWorktreePool();
      if (created2) {
        await removeWorktree(created2.repo_root, created2.worktree_root, created2.branch);
      }
      if (created1) {
        await removeWorktree(created1.repo_root, created1.worktree_root, created1.branch);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("warm pool discards dirty slots, falls back to a fresh worktree, and replenishes clean", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warm-pool-fallback-"));
    const repo = path.join(root, "repo");
    const parent = path.join(root, "wt");
    const wt1 = path.join(parent, "job-1");
    const wt2 = path.join(parent, "job-2");
    let created1: Awaited<ReturnType<typeof createWorktree>> | null = null;
    let created2: Awaited<ReturnType<typeof createWorktree>> | null = null;
    try {
      initTestRepo(repo);
      fs.writeFileSync(path.join(repo, ".env"), "FALLBACK=1\n");
      const env = { BRAWN_WORKTREE_WARM_POOL: "1" };
      created1 = await createWorktree(repo, wt1, "brawn/fallback-1", env);
      await waitForWarmPoolIdle(created1.repo_root);
      const warmName = fs
        .readdirSync(parent)
        .find((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.ok(warmName);
      const warmDir = path.join(parent, warmName);
      fs.writeFileSync(path.join(warmDir, "leaked.txt"), "dirty\n");

      created2 = await createWorktree(repo, wt2, "brawn/fallback-2", env);
      assert.equal(fs.existsSync(path.join(created2.worktree_root, "leaked.txt")), false);
      assert.equal(fs.existsSync(warmDir), false);
      assert.equal(fs.readFileSync(path.join(created2.worktree_root, ".env"), "utf8"), "FALLBACK=1\n");
      assert.equal(
        execFileSync("git", ["status", "--porcelain"], {
          cwd: created2.worktree_root,
          encoding: "utf8",
        }).trim(),
        "",
      );

      await waitForWarmPoolIdle(created1.repo_root);
      const replenished = fs
        .readdirSync(parent)
        .find((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.ok(replenished);
      const replenishedDir = path.join(parent, replenished);
      assert.equal(fs.existsSync(path.join(replenishedDir, "leaked.txt")), false);
      assert.equal(
        execFileSync("git", ["status", "--porcelain"], {
          cwd: replenishedDir,
          encoding: "utf8",
        }).trim(),
        "",
      );
    } finally {
      await clearWarmWorktreePool();
      if (created2) {
        await removeWorktree(created2.repo_root, created2.worktree_root, created2.branch);
      }
      if (created1) {
        await removeWorktree(created1.repo_root, created1.worktree_root, created1.branch);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("warm pool never claims a slot warmed with different warmup settings", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warm-pool-config-"));
    const repo = path.join(root, "repo");
    const parent = path.join(root, "wt");
    const wt1 = path.join(parent, "job-1");
    const wt2 = path.join(parent, "job-2");
    let created1: Awaited<ReturnType<typeof createWorktree>> | null = null;
    let created2: Awaited<ReturnType<typeof createWorktree>> | null = null;
    try {
      initTestRepo(repo);
      fs.writeFileSync(path.join(repo, ".env"), "CONFIG=1\n");
      const envA = {
        BRAWN_WORKTREE_WARM_POOL: "1",
        BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1",
      };
      created1 = await createWorktree(repo, wt1, "brawn/cfg-1", envA);
      await waitForWarmPoolIdle(created1.repo_root);
      const warmName = fs
        .readdirSync(parent)
        .find((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.ok(warmName);
      const oldWarmDir = path.join(parent, warmName);
      assert.equal(fs.readFileSync(path.join(oldWarmDir, ".env"), "utf8"), "CONFIG=1\n");

      const envB = { BRAWN_WORKTREE_WARM_POOL: "1", BRAWN_WORKTREE_WARMUP: "0" };
      created2 = await createWorktree(repo, wt2, "brawn/cfg-2", envB);
      assert.equal(created2.warmup?.enabled, false);
      assert.deepEqual(created2.warmup?.copied_env_files ?? [], []);
      assert.equal(fs.existsSync(path.join(created2.worktree_root, ".env")), false);
      assert.equal(fs.existsSync(oldWarmDir), false, "mismatched warm slot must be discarded");

      await waitForWarmPoolIdle(created1.repo_root);
      const replenishedNames = fs
        .readdirSync(parent)
        .filter((name) => name.startsWith(WARM_POOL_DIR_PREFIX));
      assert.equal(replenishedNames.length, 1);
      assert.equal(
        fs.existsSync(path.join(parent, replenishedNames[0], ".env")),
        false,
        "replacement warm slot must use the current warmup settings",
      );
    } finally {
      await clearWarmWorktreePool();
      if (created2) {
        await removeWorktree(created2.repo_root, created2.worktree_root, created2.branch);
      }
      if (created1) {
        await removeWorktree(created1.repo_root, created1.worktree_root, created1.branch);
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("warm pool is opt-outable and disabled automatically under VITEST", async () => {
    assert.equal(isWarmWorktreePoolEnabled({ BRAWN_WORKTREE_WARM_POOL: "0" }), false);
    assert.equal(
      isWarmWorktreePoolEnabled({ BRAWN_WORKTREE_WARM_POOL: "1", VITEST: "1" }),
      true,
    );
    if (process.env.VITEST) {
      assert.equal(isWarmWorktreePoolEnabled({}), false);
    }
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warm-pool-off-"));
    const repo = path.join(root, "repo");
    const parent = path.join(root, "wt");
    try {
      initTestRepo(repo);
      const created = await createWorktree(repo, path.join(parent, "job-off"), "brawn/off", {
        BRAWN_WORKTREE_WARM_POOL: "0",
        BRAWN_WORKTREE_WARMUP: "0",
      });
      assert.deepEqual(
        fs.readdirSync(parent).filter((name) => name.startsWith(WARM_POOL_DIR_PREFIX)),
        [],
      );
      await removeWorktree(created.repo_root, created.worktree_root, created.branch);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
