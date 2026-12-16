import { describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { createWorktree, removeWorktree } from "./git_ops";
import { removeWorktreeAsync } from "./git_ops_async";
import {
  DEFAULT_WARMUP_DEP_DIRS,
  warmupWorktree,
  warmupWorktreeAsync,
} from "./worktree_warmup";

const DIR_LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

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

      const created = createWorktree(repo, wt, "brawn/warmup-1", {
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

  test("auto-discovers depth-1 workspace dep dirs (capped at 12) without hardcoded ui/node_modules or symlink escapes", async () => {
    assert.deepEqual([...DEFAULT_WARMUP_DEP_DIRS], ["node_modules", ".venv", "venv"]);

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-mono-"));
    try {
      const repo = path.join(root, "repo");
      const outside = path.join(root, "outside");
      const wt1 = path.join(root, "wt", "job-mono-sync");
      const wt2 = path.join(root, "wt", "job-mono-async");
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
      const syncReport = warmupWorktree(repo, wt1, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      assert.deepEqual(syncReport.warmed_dirs, ["backend/.venv", "frontend/node_modules"]);
      assert.equal(
        fs.readFileSync(path.join(wt1, "frontend", "node_modules", "react", "index.js"), "utf8"),
        "module.exports = 'react';\n",
      );
      assert.equal(fs.existsSync(path.join(wt1, "docs", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "tracked-pkg", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "escaped", "node_modules")), false);
      assert.equal(fs.existsSync(path.join(wt1, "frontend", ".venv")), false);

      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/mono-2", wt2, "HEAD"], {
        cwd: repo,
      });
      const asyncReport = await warmupWorktreeAsync(repo, wt2, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      assert.deepEqual(asyncReport.warmed_dirs, ["backend/.venv", "frontend/node_modules"]);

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
      const capReport = warmupWorktree(repo, wtCap, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      assert.equal(capReport.warmed_dirs.length, 12);

      removeWorktree(repo, wt1, "brawn/mono-1");
      removeWorktree(repo, wt2, "brawn/mono-2");
      removeWorktree(repo, wtCap, "brawn/mono-cap");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("honors BRAWN_WORKTREE_WARMUP_DIRS override for nested monorepo layouts while enforcing gitignore and bounds", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-warmup-env-"));
    try {
      const repo = path.join(root, "repo");
      const wt1 = path.join(root, "wt", "job-env-1");
      const wt2 = path.join(root, "wt", "job-env-2");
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
      const syncReport = warmupWorktree(repo, wt1, { env });
      assert.deepEqual(syncReport.warmed_dirs, ["apps/web/node_modules", "services/api/.venv"]);
      assert.equal(
        fs.readFileSync(path.join(wt1, "apps", "web", "node_modules", "next", "index.js"), "utf8"),
        "module.exports = 'next';\n",
      );
      assert.equal(fs.existsSync(path.join(wt1, "frontend", "node_modules")), false);

      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/env-2", wt2, "HEAD"], {
        cwd: repo,
      });
      const asyncReport = await warmupWorktreeAsync(repo, wt2, { env });
      assert.deepEqual(asyncReport.warmed_dirs, ["apps/web/node_modules", "services/api/.venv"]);

      removeWorktree(repo, wt1, "brawn/env-1");
      removeWorktree(repo, wt2, "brawn/env-2");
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
      const wtAsync = path.join(root, "wt", "job-async");
      initTestRepo(repo);

      fs.writeFileSync(path.join(repo, ".env"), "LOCAL=1\n");
      fs.mkdirSync(path.join(repo, "node_modules", "keep-me"), { recursive: true });
      const sentinel = path.join(repo, "node_modules", "keep-me", "index.js");
      fs.writeFileSync(sentinel, "module.exports = 'main-repo';\n");

      // 1. Non-CoW platform without BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK=1 skips mutable link with warning.
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/safe-1", wtSafe, "HEAD"], {
        cwd: repo,
      });
      const skipped = warmupWorktree(repo, wtSafe, { env: {}, platform: "win32" });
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
      const linked = warmupWorktree(repo, wtLinked, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
        platform: process.platform === "win32" ? "win32" : "freebsd",
      });
      assert.deepEqual(linked.warmed_dirs, ["node_modules"]);
      assert.ok(linked.strategy === "symlink" || linked.strategy === "junction");
      assert.ok(linked.warnings.some((w) => /affect the main repo/.test(w)));

      const removedSync = removeWorktree(repo, wtLinked, "brawn/linked-1");
      assert.equal(removedSync.cleaned, true);
      assert.equal(fs.existsSync(wtLinked), false);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "module.exports = 'main-repo';\n");

      // 3. Async warmup + removeWorktreeAsync also preserves main repo node_modules.
      execFileSync("git", ["worktree", "add", "-q", "-b", "brawn/async-1", wtAsync, "HEAD"], {
        cwd: repo,
      });
      await warmupWorktreeAsync(repo, wtAsync, {
        env: { BRAWN_WORKTREE_WARMUP_ALLOW_SYMLINK: "1" },
      });
      const removedAsync = await removeWorktreeAsync(repo, wtAsync, "brawn/async-1");
      assert.equal(removedAsync.cleaned, true);
      assert.equal(fs.readFileSync(sentinel, "utf8"), "module.exports = 'main-repo';\n");

      removeWorktree(repo, wtSafe, "brawn/safe-1");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
