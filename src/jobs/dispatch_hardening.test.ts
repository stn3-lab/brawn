import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { GenericHostAdapter } from "../adapters/generic_adapter";
import { HttpError } from "../daemon/routes/shared";
import { attachClientDisconnectAbort, handleTasksCollection } from "../daemon/routes/tasks";
import { DISPATCH_REQUEST_TIMEOUT_MS, DaemonClient } from "../mcp/daemon_client";
import { TOOL_DEFINITIONS } from "../mcp/tools";
import { closeStateDb } from "../shared/state_db";
import { ActiveDependsOnError, DispatchAbortedError } from "./dispatch";
import * as git_ops from "./git_ops";
import {
  resolveDefaultIdleTimeoutSec,
  resolveReviewerIdleTimeoutSec,
  resolveReviewerTimeoutSec,
} from "./helpers";
import { JobManager } from "./manager";
import { VALID_REASONING_EFFORTS } from "./types";
import { rmWithRetry } from "../shared/utils";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeCapabilities() {
  return {
    codex: true,
    claude: false,
    dsh: false,
    agy: false,
    agentapi: false,
    default_executor: "codex" as const,
    executors: [{ name: "codex" as const, available: true, path: "/usr/bin/codex", version: "1.0", is_default: true }],
  };
}

function initGitRepo(repoDir: string): void {
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir });
  execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repoDir });
  fs.writeFileSync(path.join(repoDir, "allowed.txt"), "initial\n");
  fs.writeFileSync(path.join(repoDir, "outside.txt"), "initial\n");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    closeStateDb(dir);
    rmWithRetry(dir);
  }
});

describe("Wave 1B dispatch, schema SSOT, wake honesty, and merge guard", () => {
  it("aligns MCP dispatch_task reasoning_effort and merge_task allow_outside_paths with backend contract", () => {
    const dispatchTool = TOOL_DEFINITIONS.find((t) => t.name === "dispatch_task");
    const props = (dispatchTool?.inputSchema as Record<string, any>)?.properties ?? {};
    expect(props.reasoning_effort?.enum).toEqual([...VALID_REASONING_EFFORTS]);
    expect(props.reasoning_effort?.enum).toContain("max");

    const mergeTool = TOOL_DEFINITIONS.find((t) => t.name === "merge_task");
    const mergeProps = (mergeTool?.inputSchema as Record<string, any>)?.properties ?? {};
    expect(mergeProps.allow_outside_paths?.type).toBe("boolean");
  });

  it("reports end_your_turn:false and auto_wake_supported:false when host lacks native wake", async () => {
    const stateDir = makeTempDir("brawn-wake-honesty-state-");
    const repoDir = makeTempDir("brawn-wake-honesty-repo-");
    const manager = new JobManager(stateDir, {
      hostAdapter: new GenericHostAdapter(),
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    try {
      const result = await manager.dispatchTask({
        executor: "codex",
        prompt: "inspect",
        cwd: repoDir,
        mode: "read_only",
        role: "explorer",
      });
      expect(result.end_your_turn).toBe(false);
      expect(result.auto_wake_supported).toBe(false);
      expect(String(result.next_step)).toMatch(/inspect_task|list_tasks/);
      await manager.doneEvents.get(String(result.job_id))?.promise;
    } finally {
      manager.dispose();
    }
  });

  it("defaults codex reviewer reasoning effort to low only when the caller omitted it", async () => {
    const stateDir = makeTempDir("brawn-reviewer-effort-state-");
    const repoDir = makeTempDir("brawn-reviewer-effort-repo-");
    const emptyHome = makeTempDir("brawn-reviewer-effort-home-");
    const captured: Array<string | undefined> = [];
    const manager = new JobManager(stateDir, {
      env: {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        APPDATA: emptyHome,
        LOCALAPPDATA: emptyHome,
        XDG_CONFIG_HOME: emptyHome,
      },
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: (_executor, _prompt, _cwd, _mode, _last, _model, _session, _git, _wt, _env, extras) => {
        captured.push(extras?.reasoningEffort);
        return [[process.execPath, "-e", "process.exit(0)"], null];
      },
    });
    try {
      const implicit = await manager.dispatchTask({
        executor: "codex",
        prompt: "review the diff",
        cwd: repoDir,
        mode: "read_only",
        role: "reviewer",
      });
      await manager.doneEvents.get(String(implicit.job_id))?.promise;
      expect(captured.at(-1)).toBe("low");
      expect(manager.loadMeta(String(implicit.job_id)).reasoning_effort).toBe("low");

      const inherited = await manager.dispatchTask({
        executor: "codex",
        prompt: "review the diff",
        cwd: repoDir,
        mode: "read_only",
        role: "reviewer",
        reasoningEffort: "inherit",
      });
      await manager.doneEvents.get(String(inherited.job_id))?.promise;
      expect(captured.at(-1)).toBe("low");

      const explicit = await manager.dispatchTask({
        executor: "codex",
        prompt: "review the diff",
        cwd: repoDir,
        mode: "read_only",
        role: "reviewer",
        reasoningEffort: "high",
      });
      await manager.doneEvents.get(String(explicit.job_id))?.promise;
      expect(captured.at(-1)).toBe("high");

      // Without local dsh profile config or an explicit provider::model, dsh falls back to inherit.
      const dshUnconfigured = await manager.dispatchTask({
        executor: "dsh",
        prompt: "review the diff",
        cwd: repoDir,
        mode: "read_only",
        role: "reviewer",
      });
      await manager.doneEvents.get(String(dshUnconfigured.job_id))?.promise;
      expect(captured.at(-1)).toBe("inherit");

      // With an explicit provider::model, dsh resolves the calibrated reviewer effort deterministically.
      const dshWithModel = await manager.dispatchTask({
        executor: "dsh",
        prompt: "review the diff",
        cwd: repoDir,
        mode: "read_only",
        role: "reviewer",
        model: "deepseek::deepseek-reasoner",
      });
      await manager.doneEvents.get(String(dshWithModel.job_id))?.promise;
      expect(captured.at(-1)).toMatch(/^(?:low|medium)$/);
      expect(manager.loadMeta(String(dshWithModel.job_id)).reasoning_effort).toBe("medium");
    } finally {
      manager.dispose();
    }
  });

  it("caps reviewer wall and idle time at 300s/180s unless the caller or env overrides them", async () => {
    expect(resolveReviewerTimeoutSec({})).toBe(300);
    expect(resolveReviewerTimeoutSec({ BRAWN_REVIEWER_TIMEOUT_SEC: "5" })).toBe(30);
    expect(resolveReviewerTimeoutSec({ BRAWN_REVIEWER_TIMEOUT_SEC: "999999" })).toBe(86_400);
    expect(resolveReviewerTimeoutSec({ BRAWN_REVIEWER_TIMEOUT_SEC: "invalid" })).toBe(300);
    expect(resolveReviewerIdleTimeoutSec({})).toBe(180);
    expect(resolveReviewerIdleTimeoutSec({ BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "0" })).toBe(0);
    expect(resolveReviewerIdleTimeoutSec({ BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "10" })).toBe(60);
    expect(resolveReviewerIdleTimeoutSec({ BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "999999" })).toBe(7_200);
    expect(resolveReviewerIdleTimeoutSec({ BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "-5" })).toBe(180);
    expect(resolveReviewerIdleTimeoutSec({ BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "invalid" })).toBe(180);
    expect(resolveDefaultIdleTimeoutSec({})).toBe(600);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "0" })).toBe(0);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "10" })).toBe(60);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "900" })).toBe(900);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "999999" })).toBe(7_200);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "-5" })).toBe(600);
    expect(resolveDefaultIdleTimeoutSec({ BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "invalid" })).toBe(600);
    const stateDir = makeTempDir("brawn-reviewer-timeout-state-");
    const repoDir = makeTempDir("brawn-reviewer-timeout-repo-");
    const manager = new JobManager(stateDir, {
      env: { BRAWN_REVIEWER_TIMEOUT_SEC: "450", BRAWN_REVIEWER_IDLE_TIMEOUT_SEC: "240" },
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    try {
      const implicit = await manager.dispatchTask({
        executor: "codex",
        prompt: "review the diff",
        cwd: repoDir,
        role: "reviewer",
      });
      await manager.doneEvents.get(String(implicit.job_id))?.promise;
      expect(manager.loadMeta(String(implicit.job_id)).timeout_sec).toBe(450);
      expect(manager.loadMeta(String(implicit.job_id)).idle_timeout_sec).toBe(240);

      const explicit = await manager.dispatchTask({
        executor: "codex",
        prompt: "review the diff",
        cwd: repoDir,
        role: "reviewer",
        timeoutSec: 900,
        idleTimeoutSec: 360,
      });
      await manager.doneEvents.get(String(explicit.job_id))?.promise;
      expect(manager.loadMeta(String(explicit.job_id)).timeout_sec).toBe(900);
      expect(manager.loadMeta(String(explicit.job_id)).idle_timeout_sec).toBe(360);

      const implementer = await manager.dispatchTask({
        executor: "codex",
        prompt: "implement the change",
        cwd: repoDir,
        role: "implementer",
      });
      await manager.doneEvents.get(String(implementer.job_id))?.promise;
      expect(manager.loadMeta(String(implementer.job_id)).timeout_sec).toBe(14_400);
      expect(manager.loadMeta(String(implementer.job_id)).idle_timeout_sec).toBe(600);

      const envOverrideManager = new JobManager(stateDir, {
        env: { BRAWN_DEFAULT_IDLE_TIMEOUT_SEC: "900" },
        probeCapabilities: async () => fakeCapabilities(),
        buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
      });
      try {
        const overriddenImpl = await envOverrideManager.dispatchTask({
          executor: "codex",
          prompt: "implement with env idle timeout",
          cwd: repoDir,
          role: "implementer",
        });
        await envOverrideManager.doneEvents.get(String(overriddenImpl.job_id))?.promise;
        expect(envOverrideManager.loadMeta(String(overriddenImpl.job_id)).idle_timeout_sec).toBe(900);

        const defaultReviewer = await envOverrideManager.dispatchTask({
          executor: "codex",
          prompt: "review keeps 180s default",
          cwd: repoDir,
          role: "reviewer",
        });
        await envOverrideManager.doneEvents.get(String(defaultReviewer.job_id))?.promise;
        expect(envOverrideManager.loadMeta(String(defaultReviewer.job_id)).idle_timeout_sec).toBe(180);
      } finally {
        envOverrideManager.dispose();
      }
    } finally {
      manager.dispose();
    }
  });

  it("aborts pre-spawn dispatch without spawning a ghost worker or persisting a job", async () => {
    const stateDir = makeTempDir("brawn-abort-state-");
    const repoDir = makeTempDir("brawn-abort-repo-");
    let spawnCalled = false;
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => {
        spawnCalled = true;
        return [[process.execPath, "-e", "process.exit(0)"], null];
      },
    });
    try {
      const controller = new AbortController();
      controller.abort(new Error("client disconnected"));
      await expect(
        manager.dispatchTask({
          executor: "codex",
          prompt: "should not run",
          cwd: repoDir,
          signal: controller.signal,
        }),
      ).rejects.toBeInstanceOf(DispatchAbortedError);
      expect(spawnCalled).toBe(false);
      expect(manager.loadAllMetas()).toHaveLength(0);
    } finally {
      manager.dispose();
    }
  });

  it("blocks worktree merge when edits fall outside allowed_paths unless allowOutsidePaths is true", async () => {
    const stateDir = makeTempDir("brawn-merge-guard-state-");
    const repoDir = makeTempDir("brawn-merge-guard-repo-");
    initGitRepo(repoDir);

    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: (_executor, _prompt, effectiveCwd) => [
        [
          process.execPath,
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(path.join(effectiveCwd, "outside.txt"))}, "modified\\n");`,
        ],
        null,
      ],
    });
    try {
      const result = await manager.dispatchTask({
        executor: "codex",
        prompt: "edit files",
        cwd: repoDir,
        useWorktree: true,
        allowedPaths: ["allowed.txt"],
      });
      const jobId = String(result.job_id);
      await manager.doneEvents.get(jobId)?.promise;

      const blocked = await manager.mergeWorktree(jobId, { cleanup: true });
      expect(blocked.applied).toBe(false);
      expect(blocked.blocked_by_allowed_paths).toBe(true);
      expect(blocked.outside_allowed_paths).toEqual(["outside.txt"]);
      expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("initial\n");

      const forced = await manager.mergeWorktree(jobId, {
        cleanup: true,
        allowOutsidePaths: true,
      });
      expect(forced.applied).toBe(true);
      expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("modified\n");
    } finally {
      manager.dispose();
    }
  });

  it("honors per-request timeout overrides on DaemonClient.post", async () => {
    expect(DISPATCH_REQUEST_TIMEOUT_MS).toBeGreaterThanOrEqual(120_000);
    const client = new DaemonClient({
      requestTimeoutMs: 50,
      ensureDaemon: async () => ({
        pid: process.pid,
        port: 12345,
        token: "tok",
        mode: "standalone",
        version: "0.2.5-beta",
        started_at: new Date().toISOString(),
        host_adapter: "agy",
      }),
      fetchImpl: async (_url, init) => {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, 120);
          init?.signal?.addEventListener("abort", () => {
            clearTimeout(t);
            reject(init.signal?.reason ?? new Error("aborted"));
          });
        });
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ ok: true }),
          json: async () => ({ ok: true }),
        };
      },
    });
    // Default 50ms timeout aborts a 120ms request.
    await expect(client.post("/api/fast", {})).rejects.toThrow(/timed out/i);
    // Explicit 500ms override succeeds cleanly.
    const res = await client.post("/api/tasks", {}, undefined, 500);
    expect(res.ok).toBe(true);
  });

  it("blocks >80-file outside edits, rename sources, and missing worktrees; allows new dirs", async () => {
    const stateDir = makeTempDir("brawn-merge-guard-state-");
    const repoDir = makeTempDir("brawn-merge-guard-repo-");
    initGitRepo(repoDir);
    fs.mkdirSync(path.join(repoDir, "allowed"), { recursive: true });
    for (let i = 0; i < 90; i += 1) {
      fs.writeFileSync(
        path.join(repoDir, "allowed", `f${String(i).padStart(2, "0")}.txt`),
        "base\n",
      );
    }
    fs.writeFileSync(path.join(repoDir, "zzz_outside.txt"), "base\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "seed"], { cwd: repoDir });

    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          `const fs = require("node:fs");
           const path = require("node:path");
           for (let i = 0; i < 90; i += 1) {
             const name = "f" + String(i).padStart(2, "0") + ".txt";
             fs.writeFileSync(path.join(process.cwd(), "allowed", name), "changed\\n");
           }
           fs.writeFileSync(path.join(process.cwd(), "zzz_outside.txt"), "changed\\n");`,
        ],
        null,
      ],
    });
    try {
      const dispatched = await manager.dispatchTask({
        executor: "codex",
        prompt: "touch many files",
        cwd: repoDir,
        useWorktree: true,
        allowedPaths: ["allowed/"],
      });
      const jobId = String(dispatched.job_id);
      await manager.doneEvents.get(jobId)?.promise;
      const blocked = await manager.mergeWorktree(jobId, { cleanup: true });
      expect(blocked.applied).toBe(false);
      expect(blocked.blocked_by_allowed_paths).toBe(true);
      expect(blocked.outside_allowed_paths).toEqual(["zzz_outside.txt"]);
      expect(fs.readFileSync(path.join(repoDir, "zzz_outside.txt"), "utf8")).toBe("base\n");

      // Pointing allowed_paths at the actual file lets a brand-new directory through.
      const newDirManager = new JobManager(stateDir, {
        probeCapabilities: async () => fakeCapabilities(),
        buildCliCommand: () => [
          [
            process.execPath,
            "-e",
            `const fs = require("node:fs");
             fs.mkdirSync("newdir", { recursive: true });
             fs.writeFileSync("newdir/created.txt", "hello\\n");`,
          ],
          null,
        ],
      });
      try {
        const newDirJob = await newDirManager.dispatchTask({
          executor: "codex",
          prompt: "new dir",
          cwd: repoDir,
          useWorktree: true,
          allowedPaths: ["newdir/created.txt"],
        });
        const newDirJobId = String(newDirJob.job_id);
        await newDirManager.doneEvents.get(newDirJobId)?.promise;
        const merged = await newDirManager.mergeWorktree(newDirJobId, { cleanup: true });
        expect(merged.applied).toBe(true);
        expect(fs.readFileSync(path.join(repoDir, "newdir", "created.txt"), "utf8")).toBe(
          "hello\n",
        );
      } finally {
        newDirManager.dispose();
      }

      // Renaming outside.txt into an allowed path must still be blocked by its source path.
      const renameManager = new JobManager(stateDir, {
        probeCapabilities: async () => fakeCapabilities(),
        buildCliCommand: () => [
          [
            process.execPath,
            "-e",
            `const fs = require("node:fs");
             const cp = require("node:child_process");
             fs.mkdirSync("allowed", { recursive: true });
             cp.execFileSync("git", ["mv", "outside.txt", "allowed/new.txt"]);`,
          ],
          null,
        ],
      });
      try {
        const renamed = await renameManager.dispatchTask({
          executor: "codex",
          prompt: "rename into allowed dir",
          cwd: repoDir,
          useWorktree: true,
          allowedPaths: ["allowed/new.txt"],
        });
        const renameJobId = String(renamed.job_id);
        await renameManager.doneEvents.get(renameJobId)?.promise;
        const blockedRename = await renameManager.mergeWorktree(renameJobId, { cleanup: true });
        expect(blockedRename.applied).toBe(false);
        expect(blockedRename.blocked_by_allowed_paths).toBe(true);
        expect(blockedRename.outside_allowed_paths).toContain("outside.txt");
        expect(fs.readFileSync(path.join(repoDir, "outside.txt"), "utf8")).toBe("initial\n");
      } finally {
        renameManager.dispose();
      }

      // Missing worktree fails closed instead of skipping the guard.
      const missingManager = new JobManager(stateDir, {
        probeCapabilities: async () => fakeCapabilities(),
        buildCliCommand: () => [
          [
            process.execPath,
            "-e",
            `require("node:fs").writeFileSync("outside.txt", "changed\\n");`,
          ],
          null,
        ],
      });
      try {
        const missingJob = await missingManager.dispatchTask({
          executor: "codex",
          prompt: "missing wt",
          cwd: repoDir,
          useWorktree: true,
          allowedPaths: ["allowed.txt"],
        });
        const missingJobId = String(missingJob.job_id);
        await missingManager.doneEvents.get(missingJobId)?.promise;
        const meta = missingManager.loadMeta(missingJobId);
        rmWithRetry(String(meta.worktree.worktree_root));
        const blockedMissing = await missingManager.mergeWorktree(missingJobId, { cleanup: false });
        expect(blockedMissing.applied).toBe(false);
        expect(blockedMissing.blocked_by_allowed_paths).toBe(true);
      } finally {
        missingManager.dispose();
      }
    } finally {
      manager.dispose();
    }
  });

  it("blocks out-of-scope deletions when the job effective cwd was removed", async () => {
    const stateDir = makeTempDir("brawn-deleted-cwd-state-");
    const repoDir = makeTempDir("brawn-deleted-cwd-repo-");
    initGitRepo(repoDir);
    fs.mkdirSync(path.join(repoDir, "sub"), { recursive: true });
    fs.writeFileSync(path.join(repoDir, "sub", "keep.txt"), "keep\n");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "add sub"], { cwd: repoDir });

    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [
        [
          process.execPath,
          "-e",
          `process.chdir(".."); require("node:fs").rmSync("sub", { recursive: true, force: true });`,
        ],
        null,
      ],
    });
    try {
      const dispatched = await manager.dispatchTask({
        executor: "codex",
        prompt: "remove effective cwd",
        cwd: path.join(repoDir, "sub"),
        useWorktree: true,
        allowedPaths: ["allowed.txt"],
      });
      const jobId = String(dispatched.job_id);
      await manager.doneEvents.get(jobId)?.promise;
      const meta = manager.loadMeta(jobId);
      expect(fs.existsSync(String(meta.effective_cwd))).toBe(false);
      const blocked = await manager.mergeWorktree(jobId, { cleanup: true });
      expect(blocked.applied).toBe(false);
      expect(blocked.blocked_by_allowed_paths).toBe(true);
      expect(blocked.outside_allowed_paths).toContain("sub/keep.txt");
      expect(fs.readFileSync(path.join(repoDir, "sub", "keep.txt"), "utf8")).toBe("keep\n");
    } finally {
      manager.dispose();
    }
  });

  it("listWorktreeChangedPaths returns null for missing worktrees and non-git directories", async () => {
    const missing = path.join(makeTempDir("brawn-lwc-missing-"), "absent");
    expect(await git_ops.listWorktreeChangedPaths(missing)).toBeNull();
    const nonGit = makeTempDir("brawn-lwc-nongit-");
    expect(await git_ops.listWorktreeChangedPaths(nonGit)).toBeNull();
  });

  it("aborts during workspace baseline capture without creating a job directory", async () => {
    const stateDir = makeTempDir("brawn-abort-capture-state-");
    const repoDir = makeTempDir("brawn-abort-capture-repo-");
    initGitRepo(repoDir);
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    let entered = false;
    let release: (tree: string | null) => void = () => {};
    const gate = new Promise<string | null>((resolve) => {
      release = resolve;
    });
    const spy = vi.spyOn(git_ops, "captureWorkspaceTree").mockImplementation(async () => {
      entered = true;
      return gate;
    });
    try {
      const controller = new AbortController();
      const pending = manager.dispatchTask({
        executor: "codex",
        prompt: "slow capture",
        cwd: repoDir,
        signal: controller.signal,
      });
      const started = Date.now();
      while (!entered && Date.now() - started < 5_000) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(entered).toBe(true);
      controller.abort(new Error("client disconnected"));
      release("0".repeat(40));
      await expect(pending).rejects.toBeInstanceOf(DispatchAbortedError);
      const jobsDir = manager.jobsDir;
      expect(fs.existsSync(jobsDir) ? fs.readdirSync(jobsDir) : []).toEqual([]);
      expect(manager.loadAllMetas()).toHaveLength(0);
    } finally {
      spy.mockRestore();
      manager.dispose();
    }
  });

  it("attaches client disconnect abort before reading POST /api/tasks bodies", async () => {
    const makeRes = (overrides: Record<string, unknown> = {}) => {
      const emitter = new EventEmitter();
      return Object.assign(emitter, {
        destroyed: false,
        closed: false,
        writableEnded: false,
        socket: { destroyed: false },
        ...overrides,
      }) as any;
    };

    const destroyed = makeRes({ destroyed: true });
    expect(attachClientDisconnectAbort(destroyed).signal.aborted).toBe(true);
    const closed = makeRes({ closed: true });
    expect(attachClientDisconnectAbort(closed).signal.aborted).toBe(true);
    const socketClosed = makeRes({ socket: { destroyed: true } });
    expect(attachClientDisconnectAbort(socketClosed).signal.aborted).toBe(true);
    const live = makeRes();
    const liveAbort = attachClientDisconnectAbort(live);
    expect(liveAbort.signal.aborted).toBe(false);
    live.emit("close");
    expect(liveAbort.signal.aborted).toBe(true);
    liveAbort.detach();
    const ended = makeRes({ writableEnded: true });
    const endedAbort = attachClientDisconnectAbort(ended);
    ended.emit("close");
    expect(endedAbort.signal.aborted).toBe(false);
    endedAbort.detach();

    let bodyReads = 0;
    let dispatched = 0;
    const deps: any = {
      manager: {
        stateDir: makeTempDir("brawn-tasks-route-state-"),
        dispatchTask: async () => {
          dispatched += 1;
          return { job_id: "none" };
        },
      },
      mode: "standalone",
      eventBus: { hasConnectedClients: () => false },
    };
    const makeReq = (onRead?: () => void) =>
      ({
        method: "POST",
        async *[Symbol.asyncIterator]() {
          bodyReads += 1;
          onRead?.();
          yield Buffer.from(JSON.stringify({ prompt: "p", cwd: "/tmp" }));
        },
      }) as any;

    await handleTasksCollection({
      deps,
      req: makeReq(),
      res: makeRes({ closed: true }),
      url: new URL("http://127.0.0.1/api/tasks"),
    } as any);
    expect(bodyReads).toBe(0);
    expect(dispatched).toBe(0);

    const abortingRes = makeRes();
    await handleTasksCollection({
      deps,
      req: makeReq(() => abortingRes.emit("close")),
      res: abortingRes,
      url: new URL("http://127.0.0.1/api/tasks"),
    } as any);
    expect(bodyReads).toBe(1);
    expect(dispatched).toBe(0);
  });

  it("documents depends_on as metadata that does not queue or block execution", () => {
    const dispatchTool = TOOL_DEFINITIONS.find((t) => t.name === "dispatch_task");
    const props = (dispatchTool?.inputSchema as Record<string, any>)?.properties ?? {};
    const description = String(props.depends_on?.description ?? "");
    expect(description).toMatch(/metadata/i);
    expect(description).toMatch(/topology/i);
    expect(description).toMatch(/does not queue or block/i);
    expect(description).toMatch(/wait for upstream/i);
  });

  it("rejects dispatch when depends_on references active upstream tasks with zero side effects", async () => {
    const stateDir = makeTempDir("brawn-depends-active-state-");
    const repoDir = makeTempDir("brawn-depends-active-repo-");
    initGitRepo(repoDir);

    let spawnCount = 0;
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => {
        spawnCount += 1;
        return [[process.execPath, "-e", "setTimeout(() => process.exit(0), 250)"], null];
      },
    });
    const worktreeSpy = vi.spyOn(git_ops, "createWorktree");

    try {
      const seedActive = (jobId: string, status: string) => {
        manager.saveMeta({
          job_id: jobId,
          executor: "codex",
          role: "implementer",
          mode: "workspace_write",
          project_root: repoDir,
          original_cwd: repoDir,
          effective_cwd: repoDir,
          status,
          created_at: 1000,
        });
      };
      seedActive("upstream-queued", "queued");
      seedActive("upstream-pending", "pending");
      seedActive("upstream-starting", "starting");
      seedActive("upstream-in-progress", "in_progress");
      seedActive("upstream-running-padded", " RUNNING ");

      const metasBefore = manager.loadAllMetas().length;
      const jobsDirBefore = fs.existsSync(manager.jobsDir) ? fs.readdirSync(manager.jobsDir) : [];

      let caught: unknown = null;
      try {
        await manager.dispatchTask({
          executor: "codex",
          prompt: "downstream step",
          cwd: repoDir,
          useWorktree: true,
          dependsOn: [
            "upstream-queued",
            " upstream-queued ",
            "upstream-pending",
            "upstream-starting",
            "upstream-in-progress",
            "upstream-running-padded",
            "unknown-pruned-id",
          ],
        });
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(ActiveDependsOnError);
      const err = caught as ActiveDependsOnError;
      expect(err.message).toContain("upstream-queued (queued)");
      expect(err.message).toContain("upstream-pending (pending)");
      expect(err.message).toContain("upstream-starting (starting)");
      expect(err.message).toContain("upstream-in-progress (in_progress)");
      expect(err.message).toContain("upstream-running-padded (running)");
      expect(err.message).not.toContain("unknown-pruned-id");
      expect(err.message).toMatch(/does not queue or block/i);
      expect(err.message).toMatch(/wait for upstream/i);
      expect(err.activeDependencies).toEqual([
        { id: "upstream-queued", status: "queued" },
        { id: "upstream-pending", status: "pending" },
        { id: "upstream-starting", status: "starting" },
        { id: "upstream-in-progress", status: "in_progress" },
        { id: "upstream-running-padded", status: "running" },
      ]);

      expect(worktreeSpy).not.toHaveBeenCalled();
      expect(spawnCount).toBe(0);
      expect(manager.loadAllMetas()).toHaveLength(metasBefore);
      expect(fs.existsSync(manager.jobsDir) ? fs.readdirSync(manager.jobsDir) : []).toEqual(
        jobsDirBefore,
      );
      expect(
        fs.existsSync(manager.worktreesDir) ? fs.readdirSync(manager.worktreesDir) : [],
      ).toEqual([]);

      // Live running worker blocks downstream dispatch until it finishes, then succeeds.
      const live = await manager.dispatchTask({
        executor: "codex",
        prompt: "live upstream",
        cwd: repoDir,
      });
      const liveId = String(live.job_id);
      const spawnCountAfterLive = spawnCount;

      await expect(
        manager.dispatchTask({
          executor: "codex",
          prompt: "too early downstream",
          cwd: repoDir,
          useWorktree: true,
          dependsOn: [liveId],
        }),
      ).rejects.toThrow(new RegExp(`${liveId} \\(running\\)`));
      expect(worktreeSpy).not.toHaveBeenCalled();
      expect(spawnCount).toBe(spawnCountAfterLive);

      await manager.doneEvents.get(liveId)?.promise;
      const afterDone = await manager.dispatchTask({
        executor: "codex",
        prompt: "after upstream finished",
        cwd: repoDir,
        dependsOn: [liveId],
      });
      await manager.doneEvents.get(String(afterDone.job_id))?.promise;
      expect(manager.loadMeta(String(afterDone.job_id)).depends_on).toEqual([liveId]);
    } finally {
      worktreeSpy.mockRestore();
      manager.dispose();
    }
  });

  it("allows dispatch when depends_on references terminal or unknown task ids", async () => {
    const stateDir = makeTempDir("brawn-depends-terminal-state-");
    const repoDir = makeTempDir("brawn-depends-terminal-repo-");
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    try {
      const terminalStatuses = [
        ["dep-completed", "completed"],
        ["dep-failed", "failed"],
        ["dep-timed-out", "timed_out"],
        ["dep-canceled", "canceled"],
        ["dep-interrupted", "interrupted"],
      ] as const;
      for (const [jobId, status] of terminalStatuses) {
        manager.saveMeta({
          job_id: jobId,
          executor: "codex",
          role: "implementer",
          mode: "workspace_write",
          project_root: repoDir,
          original_cwd: repoDir,
          effective_cwd: repoDir,
          status,
          created_at: 1000,
          finished_at: 1010,
        });
      }

      const dependsOn = [...terminalStatuses.map(([id]) => id), "worker-unknown-synthetic"];
      const dispatched = await manager.dispatchTask({
        executor: "codex",
        prompt: "downstream recovery",
        cwd: repoDir,
        dependsOn,
      });
      const jobId = String(dispatched.job_id);
      await manager.doneEvents.get(jobId)?.promise;
      expect(manager.loadMeta(jobId).depends_on).toEqual(dependsOn);
    } finally {
      manager.dispose();
    }
  });

  it("maps active depends_on rejection to HTTP 409 on POST /api/tasks", async () => {
    const stateDir = makeTempDir("brawn-depends-http-state-");
    const repoDir = makeTempDir("brawn-depends-http-repo-");
    const manager = new JobManager(stateDir, {
      probeCapabilities: async () => fakeCapabilities(),
      buildCliCommand: () => [[process.execPath, "-e", "process.exit(0)"], null],
    });
    try {
      manager.saveMeta({
        job_id: "active-upstream-1",
        executor: "codex",
        role: "implementer",
        mode: "workspace_write",
        project_root: repoDir,
        original_cwd: repoDir,
        effective_cwd: repoDir,
        status: "running",
        created_at: 1000,
      });

      const req = {
        method: "POST",
        headers: {},
        async *[Symbol.asyncIterator]() {
          yield Buffer.from(
            JSON.stringify({
              prompt: "dependent task",
              cwd: repoDir,
              depends_on: ["active-upstream-1"],
            }),
          );
        },
      } as any;
      const res = Object.assign(new EventEmitter(), {
        destroyed: false,
        closed: false,
        writableEnded: false,
        socket: { destroyed: false },
      }) as any;

      let caught: unknown = null;
      try {
        await handleTasksCollection({
          deps: {
            manager,
            adapter: new GenericHostAdapter(),
            mode: "standalone",
            token: "tok",
            eventBus: { hasConnectedClients: () => false },
          },
          req,
          res,
          url: new URL("http://127.0.0.1/api/tasks"),
        } as any);
      } catch (error) {
        caught = error;
      }

      expect(caught).toBeInstanceOf(HttpError);
      const httpErr = caught as HttpError;
      expect(httpErr.status).toBe(409);
      expect(httpErr.message).toContain("active-upstream-1 (running)");
      expect(httpErr.message).toMatch(/does not queue or block/i);
    } finally {
      manager.dispose();
    }
  });
});
