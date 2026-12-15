import { afterAll, beforeAll, describe, test } from "vitest";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { GenericHostAdapter } from "../../src/adapters/generic_adapter";
import { ContextMonitor } from "../../src/cockpit/context_monitor";
import { createDaemonServer, type DaemonServer } from "../../src/daemon/server";
import { JobManager } from "../../src/jobs/jobs";
import {
  applyWorktreeToRepo,
  createWorktree,
  getDiffSummary,
  removeWorktree,
} from "../../src/jobs/git_ops";
import {
  compareSemver,
  isUpdateAvailable,
  parseGitHubRelease,
} from "../../src/shared/updater";
import {
  normalizeModelName,
  parseStdout,
} from "../../src/telemetry/stream_parser";

const TOKEN = "boundary-secret-token";

describe("Refactor Functional Boundary: Daemon HTTP & Auth Contract", () => {
  let root: string;
  let uiDir: string;
  let manager: JobManager;
  let monitor: ContextMonitor;
  let server: DaemonServer;
  let base: string;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-boundary-http-"));
    uiDir = path.join(root, "ui");
    fs.mkdirSync(uiDir, { recursive: true });
    fs.writeFileSync(
      path.join(uiDir, "side-panel.html"),
      '<!doctype html><html><head><title>Brawn</title><script src="/preload.js"></script></head><body><div id="app"></div></body></html>',
    );
    manager = new JobManager(path.join(root, "state"), { env: {} });
    monitor = new ContextMonitor({ stateDir: manager.stateDir, jobManager: manager });
    server = createDaemonServer({
      manager,
      monitor,
      adapter: new GenericHostAdapter(),
      mode: "standalone",
      token: TOKEN,
      uiDir,
    });
    const bound = await server.start(0);
    base = bound.url;
  });

  afterAll(async () => {
    await server?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function bearer(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${TOKEN}`, ...extra };
  }

  test("unauthenticated API calls fail closed with 401 while /api/health is public", async () => {
    const health = await fetch(`${base}/api/health`);
    assert.equal(health.status, 200);
    const healthJson = (await health.json()) as Record<string, unknown>;
    assert.equal(healthJson.ok, true);
    assert.deepEqual(healthJson.host_capabilities, {
      supportsSidecar: false,
      supportsNativeWake: false,
      supportsContextTelemetry: false,
      supportsSidebarTitle: false,
      supportsHookInjection: false,
    });

    for (const endpoint of [
      "/api/state/cockpit",
      "/api/settings",
      "/api/tasks",
      "/api/trajectory",
      "/api/stats",
      "/api/benchmark",
    ]) {
      const res = await fetch(`${base}${endpoint}`);
      assert.equal(res.status, 401, `${endpoint} must reject unauthenticated requests`);
    }
  });

  test("session cookie supports GET and blocks cross-origin POST mutations (CSRF)", async () => {
    const authRes = await fetch(`${base}/api/auth/session`, {
      method: "POST",
      headers: bearer({ "Content-Type": "application/json" }),
      body: "{}",
    });
    assert.equal(authRes.status, 200);
    const cookieHeader = (authRes.headers.get("set-cookie") ?? "").split(";")[0];
    assert.match(cookieHeader, /^brawn_session=/);

    const okGet = await fetch(`${base}/api/settings`, {
      headers: { Cookie: cookieHeader },
    });
    assert.equal(okGet.status, 200);

    const crossOriginPost = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: {
        Cookie: cookieHeader,
        Origin: "https://evil.example",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ language: "en" }),
    });
    assert.equal(crossOriginPost.status, 403);
  });

  test("settings GET -> POST -> reset preserves unified settings wire contract", async () => {
    const initial = await fetch(`${base}/api/settings`, { headers: bearer() });
    assert.equal(initial.status, 200);
    const initialBody = (await initial.json()) as Record<string, unknown>;
    assert.equal(typeof initialBody.default_executor, "string");
    assert.equal(typeof initialBody.delegation_granularity, "string");

    const updated = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: bearer({ "Content-Type": "application/json" }),
      body: JSON.stringify({ language: "en", delegation_granularity: "fine" }),
    });
    assert.equal(updated.status, 200);
    const updatedBody = (await updated.json()) as {
      ok: boolean;
      settings: Record<string, unknown>;
    };
    assert.equal(updatedBody.ok, true);
    assert.equal(updatedBody.settings.language, "en");
    assert.equal(updatedBody.settings.delegation_granularity, "fine");

    const reset = await fetch(`${base}/api/settings`, {
      method: "POST",
      headers: bearer({ "Content-Type": "application/json" }),
      body: JSON.stringify({ reset: true }),
    });
    assert.equal(reset.status, 200);
    const resetBody = (await reset.json()) as {
      ok: boolean;
      settings: Record<string, unknown>;
    };
    assert.equal(resetBody.ok, true);
    assert.equal(resetBody.settings.delegation_granularity, "balanced");
  });

  test("cockpit, tasks, trajectory, stats, actions, and hook-event endpoints stay consistent", async () => {
    const cockpit = await fetch(`${base}/api/state/cockpit`, { headers: bearer() });
    assert.equal(cockpit.status, 200);
    const cockpitBody = (await cockpit.json()) as Record<string, unknown>;
    assert.equal(cockpitBody.ok, true);
    assert.ok(cockpitBody.dashboard);

    const tasks = await fetch(`${base}/api/tasks`, { headers: bearer() });
    assert.equal(tasks.status, 200);
    const tasksBody = (await tasks.json()) as { ok: boolean; tasks: unknown[] };
    assert.equal(tasksBody.ok, true);
    assert.ok(Array.isArray(tasksBody.tasks));

    const traj = await fetch(`${base}/api/trajectory`, { headers: bearer() });
    assert.equal(traj.status, 200);

    const stats = await fetch(`${base}/api/stats`, { headers: bearer() });
    assert.equal(stats.status, 200);

    const benchmark = await fetch(
      `${base}/api/benchmark?project_root=${encodeURIComponent(root)}&since_days=7`,
      { headers: bearer() },
    );
    assert.equal(benchmark.status, 200);
    const benchmarkBody = (await benchmark.json()) as Record<string, unknown>;
    assert.equal(benchmarkBody.ok, true);
    assert.ok(benchmarkBody.totals);
    assert.ok(Array.isArray(benchmarkBody.strategies));
    assert.ok(Array.isArray(benchmarkBody.granularity_curve));

    const sessionMode = await fetch(`${base}/api/actions/session-mode`, {
      method: "POST",
      headers: bearer({ "Content-Type": "application/json" }),
      body: JSON.stringify({ conversation_id: "conv-boundary-1", enabled: false }),
    });
    assert.equal(sessionMode.status, 200);
    const sessionBody = (await sessionMode.json()) as Record<string, unknown>;
    assert.equal(sessionBody.ok, true);

    const hookRes = await fetch(`${base}/api/host/hook-event`, {
      method: "POST",
      headers: bearer({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        event: "stop",
        conversationId: "conv-boundary-1",
        payload: { fullyIdle: true },
      }),
    });
    assert.equal(hookRes.status, 200);

    const unknownRoute = await fetch(`${base}/api/does-not-exist`, { headers: bearer() });
    assert.equal(unknownRoute.status, 404);
  });
});

describe("Refactor Functional Boundary: Git Worktree, Stream Parser & Updater Contracts", () => {
  test("git worktree create -> diff -> merge -> remove round-trip preserves changes", () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-boundary-git-"));
    try {
      const repo = path.join(root, "repo");
      const wtRoot = path.join(root, "wt", "task-1");
      fs.mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "Test User"], { cwd: repo });
      fs.writeFileSync(path.join(repo, "hello.txt"), "initial\n");
      execFileSync("git", ["add", "hello.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const created = createWorktree(repo, wtRoot, "brawn/boundary-1");
      assert.ok(fs.existsSync(created.worktree_root));
      fs.writeFileSync(path.join(created.worktree_root, "hello.txt"), "initial\nupdated\n");
      fs.writeFileSync(path.join(created.worktree_root, "new-file.txt"), "brand new\n");

      const diff = getDiffSummary(created.worktree_root, true, 100, 0);
      assert.ok(diff.changed_files.length >= 2);
      assert.match(diff.diff ?? "", /updated/);

      const merged = applyWorktreeToRepo(created.worktree_root, repo);
      assert.equal(merged.applied, true);
      assert.equal(fs.readFileSync(path.join(repo, "hello.txt"), "utf8"), "initial\nupdated\n");
      assert.equal(fs.readFileSync(path.join(repo, "new-file.txt"), "utf8"), "brand new\n");

      const cleaned = removeWorktree(repo, created.worktree_root, created.branch);
      assert.equal(cleaned.cleaned, true);
      assert.equal(fs.existsSync(created.worktree_root), false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test("stream parser preserves step extraction and model normalization across executors", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-boundary-stream-"));
    try {
      const claudeLog = path.join(dir, "claude.log");
      fs.writeFileSync(
        claudeLog,
        [
          JSON.stringify({ type: "system", subtype: "init", model: "claude-sonnet-4-6" }),
          JSON.stringify({
            type: "assistant",
            message: {
              content: [{ type: "tool_use", name: "Bash", input: { command: "npm test" } }],
            },
          }),
          JSON.stringify({ type: "result", subtype: "success", result: "Done" }),
        ].join("\n") + "\n",
      );
      const claudeSnap = parseStdout(claudeLog, "claude");
      assert.ok(claudeSnap.steps.length >= 1);

      const codexLog = path.join(dir, "codex.log");
      fs.writeFileSync(
        codexLog,
        [
          JSON.stringify({
            type: "item.completed",
            item: { type: "command_execution", command: "vitest run", exit_code: 0 },
          }),
          JSON.stringify({ type: "turn.completed" }),
        ].join("\n") + "\n",
      );
      const codexSnap = parseStdout(codexLog, "codex");
      assert.ok(codexSnap.steps.length >= 1);

      assert.equal(normalizeModelName("auto/claude-sonnet-4-6[1m]"), "claude-sonnet-4-6");
      assert.equal(normalizeModelName("deepseek::deepseek-reasoner"), "deepseek-reasoner");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test("updater semver and GitHub release parser maintain exact precedence", () => {
    assert.ok(compareSemver("0.2.4", "0.2.3-beta") > 0);
    assert.ok(compareSemver("0.2.3", "0.2.3-beta") > 0);
    assert.equal(compareSemver("0.2.3-beta", "0.2.3-beta"), 0);
    assert.equal(isUpdateAvailable("0.2.3-beta", "0.2.4-beta"), true);
    assert.equal(isUpdateAvailable("0.2.3", "0.2.3-beta"), false);

    const parsed = parseGitHubRelease({
      tag_name: "v0.3.0",
      html_url: "https://github.com/stn3-lab/brawn/releases/tag/v0.3.0",
      body: "<!-- brawn-update: critical -->\n<!-- brawn-min-version: 0.2.0 -->\nRelease summary line.",
      published_at: "2026-12-16T00:00:00Z",
      assets: [
        {
          name: "brawn-v0.3.0.tar.gz",
          browser_download_url: "https://github.com/stn3-lab/brawn/releases/download/v0.3.0/brawn-v0.3.0.tar.gz",
        },
        {
          name: "SHA256SUMS.txt",
          browser_download_url: "https://github.com/stn3-lab/brawn/releases/download/v0.3.0/SHA256SUMS.txt",
        },
      ],
    });
    assert.ok(parsed);
    assert.equal(parsed.version, "0.3.0");
    assert.equal(parsed.urgency, "critical");
    assert.equal(parsed.min_version, "0.2.0");
    assert.ok(parsed.assets.tar_gz_url?.endsWith(".tar.gz"));
    assert.ok(parsed.assets.sha256sums_url?.endsWith("SHA256SUMS.txt"));
  });
});
