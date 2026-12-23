#!/usr/bin/env node
/**
 * Zero-dependency user-perception verification gate for Brawn.
 *
 * Usage:
 *   node scripts/verify-perception.mjs              # Default --check mode
 *   node scripts/verify-perception.mjs --serve [--port=<n>]
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { performance } from "node:perf_hooks";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import WebSocket from "ws";

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DAEMON_ENTRY = path.join(ROOT_DIR, "dist", "daemon.mjs");
const PANEL_HTML = path.join(ROOT_DIR, "dist", "ui", "side-panel.html");
const WARM_POLL_SLA_MS = 250;
const WS_FRAME_SLA_MS = 1_500;
const STARTUP_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 5_000;
const CONV_ALPHA = "conv-perception-alpha";
const CONV_BETA = "conv-perception-beta";

function parseArgs(argv) {
  let serve = false;
  let port = 0;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--serve") serve = true;
    else if (arg === "--check") serve = false;
    else if (arg.startsWith("--port=")) port = parsePortValue(arg.slice("--port=".length));
    else if (arg === "--port") port = parsePortValue(argv[++i]);
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return { serve, port };
}

function parsePortValue(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`Invalid --port value: ${raw}`);
  }
  return n;
}

function latestSourceMtimeMs(dirs) {
  let latest = 0;
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "dist") continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && !/\.test\.[^.]+$/i.test(entry.name)) {
        const mtime = fs.statSync(full).mtimeMs;
        if (mtime > latest) latest = mtime;
      }
    }
  };
  for (const dir of dirs) walk(dir);
  return latest;
}

function ensureBuiltBundles() {
  const missing = [DAEMON_ENTRY, PANEL_HTML].filter((p) => !fs.existsSync(p));
  if (missing.length > 0) {
    const rel = missing.map((p) => path.relative(ROOT_DIR, p)).join(", ");
    console.error(`[verify:perception] Missing build artifact(s): ${rel}. Run \`npm run build:all\` first.`);
    process.exit(1);
  }
  const stale = [];
  if (fs.statSync(DAEMON_ENTRY).mtimeMs < latestSourceMtimeMs([path.join(ROOT_DIR, "src"), path.join(ROOT_DIR, "shared")])) {
    stale.push(path.relative(ROOT_DIR, DAEMON_ENTRY));
  }
  if (fs.statSync(PANEL_HTML).mtimeMs < latestSourceMtimeMs([path.join(ROOT_DIR, "ui", "src")])) {
    stale.push(path.relative(ROOT_DIR, PANEL_HTML));
  }
  if (stale.length > 0) {
    console.error(`[verify:perception] Stale build artifact(s): ${stale.join(", ")}. Run \`npm run build:all\` first.`);
    process.exit(1);
  }
}

function openSeedDb(stateDir) {
  const db = new DatabaseSync(path.join(stateDir, "brawn.db"));
  db.exec(
    "PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;" +
      "CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, meta_json TEXT NOT NULL);" +
      "CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);",
  );
  return db;
}

function writeJobFixture(db, jobsDir, meta, { stdout = "", stderr = "", lastMsg = "" } = {}) {
  const jobDir = path.join(jobsDir, meta.job_id);
  fs.mkdirSync(jobDir, { recursive: true });
  const stdoutPath = path.join(jobDir, "stdout.log");
  const stderrPath = path.join(jobDir, "stderr.log");
  const lastMsgPath = path.join(jobDir, "last_message.md");
  fs.writeFileSync(stdoutPath, stdout, "utf8");
  fs.writeFileSync(stderrPath, stderr, "utf8");
  fs.writeFileSync(lastMsgPath, lastMsg, "utf8");
  const fullMeta = {
    ...meta,
    stdout_path: stdoutPath,
    stderr_path: stderrPath,
    last_msg_path: lastMsgPath,
  };
  const updatedAt = fullMeta.finished_at ?? fullMeta.created_at ?? Math.floor(Date.now() / 1000);
  db.prepare(
    "INSERT OR REPLACE INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)",
  ).run(fullMeta.job_id, String(fullMeta.status ?? "unknown").toLowerCase(), updatedAt, JSON.stringify(fullMeta));
}

function seedFixtures(stateDir, workspaceDir) {
  const jobsDir = path.join(stateDir, "jobs");
  fs.mkdirSync(jobsDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.writeFileSync(
    path.join(stateDir, "config.json"),
    `${JSON.stringify({ default_executor: "dsh", language: "zh" }, null, 2)}\n`,
    "utf8",
  );

  const nowSec = Math.floor(Date.now() / 1000);
  const base = {
    mode: "workspace_write",
    effective_cwd: workspaceDir,
    project_root: workspaceDir,
    project_name: "perception-demo",
  };

  const db = openSeedDb(stateDir);
  try {
    writeJobFixture(
      db,
      jobsDir,
      {
        ...base,
        job_id: "perc-plan-01",
        batch_id: "perc-wave-1",
        origin_conversation_id: CONV_ALPHA,
        task_title: "Map daemon routes & cockpit state invariants",
        executor: "dsh",
        model: "deepseek-v4.1-flash",
        resolved_model: "deepseek-v4.1-flash",
        role: "explorer",
        phase: "explore",
        status: "completed",
        exit_code: 0,
        created_at: nowSec - 420,
        started_at: nowSec - 418,
        finished_at: nowSec - 350,
        telemetry: {
          input_tokens: 42_000,
          cached_input_tokens: 31_000,
          net_new_input_tokens: 11_000,
          output_tokens: 3_200,
          total_tokens: 45_200,
          turns: 5,
          tool_calls: 11,
          cost_usd: 0.04,
        },
        final_diff_summary: {
          changed_files: ["docs/route-map.md"],
          changed_files_total: 1,
          changed_file_stats: [{ path: "docs/route-map.md", additions: 48, deletions: 0 }],
          insertions: 48,
          deletions: 0,
          diff_stat: " docs/route-map.md | 48 ++++\n 1 file changed, 48 insertions(+)",
        },
      },
      {
        stdout: '{"type":"tool_use","name":"read_file","input":{"path":"src/daemon/routes/router.ts"}}\n',
        lastMsg: "Mapped all cockpit, benchmark, and WebSocket event routes with zero regressions.",
      },
    );

    writeJobFixture(
      db,
      jobsDir,
      {
        ...base,
        job_id: "perc-impl-02",
        batch_id: "perc-wave-1",
        origin_conversation_id: CONV_ALPHA,
        depends_on: ["perc-plan-01"],
        task_title: "Implement incremental JobMetaIndex freshness sync",
        executor: "codex",
        model: "gpt-5-codex",
        resolved_model: "gpt-5-codex",
        role: "implementer",
        phase: "execute",
        status: "completed",
        exit_code: 0,
        created_at: nowSec - 340,
        started_at: nowSec - 338,
        finished_at: nowSec - 180,
        telemetry: {
          input_tokens: 96_000,
          cached_input_tokens: 74_000,
          net_new_input_tokens: 22_000,
          output_tokens: 9_800,
          total_tokens: 105_800,
          turns: 9,
          tool_calls: 19,
          cost_usd: 0.36,
        },
        final_diff_summary: {
          changed_files: ["src/jobs/store.ts", "src/jobs/store.test.ts"],
          changed_files_total: 2,
          changed_file_stats: [
            { path: "src/jobs/store.ts", additions: 64, deletions: 12 },
            { path: "src/jobs/store.test.ts", additions: 92, deletions: 4 },
          ],
          insertions: 156,
          deletions: 16,
          diff_stat:
            " src/jobs/store.ts      | 76 ++++++-\n src/jobs/store.test.ts | 96 ++++++++\n 2 files changed, 156 insertions(+), 16 deletions(-)",
        },
      },
      {
        stdout: '{"type":"tool_use","name":"run_command","input":{"command":"npx vitest run src/jobs/store.test.ts"}}\n',
        lastMsg: "Implemented pendingDirs freshness tracking and verified all store unit tests pass.",
      },
    );

    writeJobFixture(
      db,
      jobsDir,
      {
        ...base,
        job_id: "perc-active-03",
        batch_id: "perc-wave-1",
        origin_conversation_id: CONV_ALPHA,
        depends_on: ["perc-impl-02"],
        task_title: "Cross-engine review of daemon latency & WS replay",
        executor: "claude",
        model: "claude-sonnet-4-5",
        resolved_model: "claude-sonnet-4-5",
        role: "reviewer",
        phase: "review",
        status: "running",
        pid: process.pid,
        created_at: nowSec - 90,
        started_at: nowSec - 88,
        telemetry: {
          input_tokens: 34_000,
          cached_input_tokens: 22_000,
          net_new_input_tokens: 12_000,
          output_tokens: 1_900,
          total_tokens: 35_900,
          turns: 3,
          tool_calls: 7,
          cost_usd: 0.14,
        },
      },
      {
        stdout:
          '{"type":"tool_use","name":"read_file","input":{"path":"src/daemon/websocket.ts"}}\n' +
          '{"type":"tool_use","name":"read_file","input":{"path":"src/daemon/routes/cockpit.ts"}}\n',
        lastMsg: "Auditing WebSocket upgrade path and cockpit payload budget...",
      },
    );

    const longError = [
      "AssertionError [ERR_ASSERTION]: Expected HTTP 200 from /api/state/cockpit under 380px narrow viewport",
      "    at verifySidePanelLayout (src/daemon/routes/cockpit.test.ts:142:11)",
      "    at process.processTicksAndRejections (node:internal/process/task_queues:95:5)",
      "Caused by: Upstream fixture seed returned truncated diff_stat for batch perc-wave-2",
      "Hint: Re-run targeted verification after restoring missing worktree baseline commit.",
    ].join("\n");

    writeJobFixture(
      db,
      jobsDir,
      {
        ...base,
        job_id: "perc-fail-04",
        batch_id: "perc-wave-2",
        origin_conversation_id: CONV_BETA,
        task_title: "Validate narrow-viewport fallback recovery & error card",
        executor: "dsh",
        model: "deepseek-v4.1-flash",
        resolved_model: "deepseek-v4.1-flash",
        role: "tester",
        phase: "verify",
        status: "failed",
        exit_code: 1,
        error: longError,
        created_at: nowSec - 240,
        started_at: nowSec - 238,
        finished_at: nowSec - 195,
        telemetry: {
          input_tokens: 28_500,
          cached_input_tokens: 14_000,
          net_new_input_tokens: 14_500,
          output_tokens: 2_100,
          total_tokens: 30_600,
          turns: 4,
          tool_calls: 8,
          total_errors: 2,
          cost_usd: 0.03,
        },
      },
      {
        stderr: `${longError}\n`,
        lastMsg: `Verification failed:\n${longError}`,
      },
    );
  } finally {
    db.close();
  }
}

function buildIsolatedEnv(stateDir, { mode, port, preloadPath }) {
  const env = { ...process.env };
  for (const key of [
    "VITEST",
    "ANTIGRAVITY_SIDECAR_WEB_PORT",
    "ANTIGRAVITY_SIDECAR_UI_TOKEN",
    "BRAWN_DAEMON_PORT",
    "BRAWN_DAEMON_MODE",
    "BRAWN_DAEMON_TOKEN",
    "BRAWN_DAEMON_DATA_DIR",
    "BRAWN_STATE_DIR",
    "BRAWN_PRELOAD_PATH",
  ]) {
    delete env[key];
  }
  env.BRAWN_DAEMON_DATA_DIR = stateDir;
  env.BRAWN_STATE_DIR = stateDir;
  env.BRAWN_HOST = "generic";
  env.BRAWN_NOTIFIER_DISABLE = "1";
  env.BRAWN_NO_BROWSER_OPEN = "1";
  env.BRAWN_DAEMON_MODE = mode;
  if (mode === "sidecar") {
    env.ANTIGRAVITY_SIDECAR_WEB_PORT = String(port);
    if (preloadPath) env.BRAWN_PRELOAD_PATH = preloadPath;
  } else {
    env.BRAWN_DAEMON_PORT = String(port);
  }
  return env;
}

async function waitForDaemonMeta(stateDir, child, stderrChunks) {
  const metaPath = path.join(stateDir, "daemon.json");
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`Daemon exited early (code=${child.exitCode}):\n${stderrChunks.join("")}`);
    }
    if (fs.existsSync(metaPath)) {
      try {
        const meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
        if (meta && Number.isInteger(meta.port) && meta.port > 0 && typeof meta.token === "string") {
          return meta;
        }
      } catch {
        // Atomic write in progress; retry next tick.
      }
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for daemon.json after ${STARTUP_TIMEOUT_MS}ms:\n${stderrChunks.join("")}`);
}

function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve({ code: child?.exitCode ?? 0, signal: child?.signalCode ?? null });
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, SHUTDOWN_TIMEOUT_MS);
    timer.unref?.();
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve({ code: child.exitCode, signal: child.signalCode });
    }
  });
}

async function timedFetch(url, headers = {}) {
  const start = performance.now();
  const res = await fetch(url, { headers });
  const text = await res.text();
  return { res, text, ms: performance.now() - start };
}

function checkWebSocket(port, token) {
  return new Promise((resolve, reject) => {
    const start = performance.now();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/events?token=${encodeURIComponent(token)}`);
    const timer = setTimeout(() => {
      ws.terminate();
      reject(new Error(`WebSocket /api/events did not deliver an initial frame within ${WS_FRAME_SLA_MS}ms`));
    }, WS_FRAME_SLA_MS);
    ws.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    ws.once("message", (raw) => {
      clearTimeout(timer);
      const ms = performance.now() - start;
      let frame;
      try {
        frame = JSON.parse(raw.toString("utf8"));
      } catch (err) {
        ws.close();
        reject(new Error(`Invalid JSON frame from /api/events: ${err}`));
        return;
      }
      ws.close();
      resolve({ frame, ms });
    });
  });
}

function isProcessAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function runCheckMode(stateDir, workspaceDir, meta, child, preloadMarker) {
  const baseUrl = `http://127.0.0.1:${meta.port}`;
  const auth = { Authorization: `Bearer ${meta.token}` };

  // 1. Preload & Health
  const preload = await timedFetch(`${baseUrl}/preload.js`);
  assert.equal(preload.res.status, 200, "GET /preload.js must return 200 OK");
  assert.ok(preload.text.includes(preloadMarker), "GET /preload.js must serve BRAWN_PRELOAD_PATH content");

  const health = await timedFetch(`${baseUrl}/api/health`);
  assert.equal(health.res.status, 200, "GET /api/health must return 200 OK");
  const healthJson = JSON.parse(health.text);
  assert.equal(healthJson.ok, true, "health.ok must be true");
  assert.equal(healthJson.mode, "sidecar", "health.mode must be sidecar");
  assert.ok(healthJson.active_jobs >= 1, "health.active_jobs must include seeded running job");

  // Warm up cockpit once, then assert warm-poll SLA (< 250ms)
  const cockpitUrl = `${baseUrl}/api/state/cockpit?conversation_id=${encodeURIComponent(CONV_ALPHA)}&scope=session`;
  await timedFetch(cockpitUrl, auth);
  const cockpit = await timedFetch(cockpitUrl, auth);
  assert.equal(cockpit.res.status, 200, "GET /api/state/cockpit must return 200 OK");
  assert.ok(
    cockpit.ms < WARM_POLL_SLA_MS,
    `GET /api/state/cockpit warm poll took ${cockpit.ms.toFixed(1)}ms (SLA < ${WARM_POLL_SLA_MS}ms)`,
  );
  const cockpitJson = JSON.parse(cockpit.text);
  assert.equal(cockpitJson.ok, true, "cockpit.ok must be true");
  assert.ok(cockpitJson.dashboard && Array.isArray(cockpitJson.dashboard.jobs), "cockpit.dashboard.jobs missing");
  assert.ok(cockpitJson.settings && typeof cockpitJson.settings === "object", "cockpit.settings missing");
  assert.ok(cockpitJson.dashboard.jobs.length >= 3, "cockpit must expose seeded jobs");

  const bench = await timedFetch(`${baseUrl}/api/benchmark`, auth);
  assert.equal(bench.res.status, 200, "GET /api/benchmark must return 200 OK");
  assert.ok(
    bench.ms < WARM_POLL_SLA_MS,
    `GET /api/benchmark took ${bench.ms.toFixed(1)}ms (SLA < ${WARM_POLL_SLA_MS}ms)`,
  );
  const benchJson = JSON.parse(bench.text);
  assert.equal(benchJson.ok, true, "benchmark.ok must be true");
  assert.ok(benchJson.totals && benchJson.totals.scanned_jobs >= 3, "benchmark.totals.scanned_jobs >= 3");

  // 2. Live WebSocket /api/events initial frame (< 1500ms)
  const wsResult = await checkWebSocket(meta.port, meta.token);
  assert.ok(wsResult.frame && typeof wsResult.frame.type === "string", "WS frame must include type");
  assert.ok(
    wsResult.ms < WS_FRAME_SLA_MS,
    `WS initial frame took ${wsResult.ms.toFixed(1)}ms (SLA < ${WS_FRAME_SLA_MS}ms)`,
  );

  // 3. Cross-process SQLite WAL freshness: poll -> external brawn.db insert -> immediate next poll
  const freshId = "perc-fresh-99";
  const beforePoll = await timedFetch(cockpitUrl, auth);
  assert.equal(beforePoll.res.status, 200);
  const nowSec = Math.floor(Date.now() / 1000);
  const freshMeta = {
    job_id: freshId,
    origin_conversation_id: CONV_ALPHA,
    task_title: "Cross-process freshness probe",
    executor: "dsh",
    role: "implementer",
    phase: "execute",
    mode: "workspace_write",
    status: "completed",
    exit_code: 0,
    created_at: nowSec - 2,
    started_at: nowSec - 2,
    finished_at: nowSec - 1,
    effective_cwd: workspaceDir,
    project_root: workspaceDir,
    project_name: "perception-demo",
  };
  const externalDb = new DatabaseSync(path.join(stateDir, "brawn.db"));
  try {
    externalDb.exec("PRAGMA busy_timeout = 5000;");
    externalDb
      .prepare(
        "INSERT OR REPLACE INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)",
      )
      .run(freshId, "completed", nowSec, JSON.stringify(freshMeta));
  } finally {
    externalDb.close();
  }
  const afterPoll = await timedFetch(cockpitUrl, auth);
  assert.equal(afterPoll.res.status, 200);
  assert.ok(
    afterPoll.ms < WARM_POLL_SLA_MS,
    `Freshness poll took ${afterPoll.ms.toFixed(1)}ms (SLA < ${WARM_POLL_SLA_MS}ms)`,
  );
  const afterJson = JSON.parse(afterPoll.text);
  const visible = (afterJson.dashboard?.jobs ?? []).some((job) => job.job_id === freshId);
  assert.ok(visible, `External brawn.db insert for ${freshId} was not visible on the very next cockpit poll`);

  // 4. Clean SIGTERM shutdown
  const daemonPid = child.pid;
  const exit = await stopChild(child);
  if (process.platform === "win32") {
    // Windows has no catchable POSIX SIGTERM: child.kill("SIGTERM") calls
    // TerminateProcess and Node reports code=null, signal="SIGTERM".
    assert.ok(
      exit.signal === "SIGTERM" || (exit.code === 0 && exit.signal === null),
      `Daemon SIGTERM shutdown expected SIGTERM termination or clean exit on win32, got code=${exit.code} signal=${exit.signal}`,
    );
  } else {
    assert.equal(exit.code, 0, `Daemon SIGTERM shutdown expected exit 0, got code=${exit.code} signal=${exit.signal}`);
    assert.equal(exit.signal, null, `Daemon SIGTERM shutdown expected null signal, got ${exit.signal}`);
  }
  assert.ok(!daemonPid || !isProcessAlive(daemonPid), "Daemon child process must not remain alive after SIGTERM");

  console.log(
    `[verify:perception] PASS (preload=200, health=200, cockpit=${cockpit.ms.toFixed(1)}ms, ` +
      `benchmark=${bench.ms.toFixed(1)}ms, ws=${wsResult.ms.toFixed(1)}ms, freshness=${afterPoll.ms.toFixed(1)}ms, sigterm=0)`,
  );
}

async function runServeMode(meta, child, signalPromise) {
  const url = `http://127.0.0.1:${meta.port}/?token=${encodeURIComponent(meta.token)}`;
  const payload = {
    ok: true,
    mode: "standalone",
    port: meta.port,
    pid: child.pid,
    url,
    conversations: [CONV_ALPHA, CONV_BETA],
  };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
  process.stdout.write(`Brawn perception server ready (380px narrow viewport recommended): ${url}\n`);

  await Promise.race([
    signalPromise,
    new Promise((resolve) => child.once("exit", resolve)),
  ]);
}

async function main() {
  const { serve, port } = parseArgs(process.argv.slice(2));
  ensureBuiltBundles();

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "brawn-perception-"));
  const stateDir = path.join(tempDir, "state");
  const workspaceDir = path.join(tempDir, "workspace");
  const mockPreloadPath = path.join(tempDir, "mock-preload.js");
  const preloadMarker = "__BRAWN_PERCEPTION_PRELOAD_OK__";
  let child = null;
  let cleanupPromise = null;
  let serveSignalResolve = null;

  const cleanup = () => {
    if (!cleanupPromise) {
      cleanupPromise = (async () => {
        await stopChild(child);
        try {
          fs.rmSync(tempDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup error
        }
      })();
    }
    return cleanupPromise;
  };

  const onSignal = (signal) => {
    if (serveSignalResolve) {
      const resolve = serveSignalResolve;
      serveSignalResolve = null;
      resolve();
      return;
    }
    void cleanup().finally(() => {
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  try {
    seedFixtures(stateDir, workspaceDir);
    fs.writeFileSync(mockPreloadPath, `window.${preloadMarker} = true;\n`, "utf8");

    const env = buildIsolatedEnv(stateDir, {
      mode: serve ? "standalone" : "sidecar",
      port: serve ? port : 0,
      preloadPath: serve ? null : mockPreloadPath,
    });
    const stderrChunks = [];
    child = spawn(process.execPath, [DAEMON_ENTRY], {
      cwd: ROOT_DIR,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stderr?.on("data", (chunk) => stderrChunks.push(chunk.toString("utf8")));

    const meta = await waitForDaemonMeta(stateDir, child, stderrChunks);
    if (serve) {
      const signalPromise = new Promise((resolve) => {
        serveSignalResolve = resolve;
      });
      await runServeMode(meta, child, signalPromise);
    } else {
      await runCheckMode(stateDir, workspaceDir, meta, child, preloadMarker);
    }
  } finally {
    serveSignalResolve = null;
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await cleanup();
  }
}

main().catch((err) => {
  console.error(`[verify:perception] FAIL: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
