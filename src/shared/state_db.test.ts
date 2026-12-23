import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { build as esbuild } from "esbuild";

import { readAllBrainHookStates, readBrainHookState } from "../cockpit/brain_state";
import { JobManager } from "../jobs/manager";
import { GLOBAL_ROLLUP_KEY, readConversationRollup, readRetentionRollups } from "../jobs/retention";
import { readPendingCompletions } from "../wake/pending_completions";
import {
  closeStateDb,
  getJobMeta,
  getKv,
  openStateDb,
  stateDbPath,
  stateDbRevision,
  upsertJobMeta,
} from "./state_db";

function tmp(prefix = "brawn-state-db-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("first open atomically auto-migrates legacy jobs, brain_state, pending_completions, and retention_rollups JSON", () => {
  const stateDir = tmp();
  const convA = "11111111-2222-4333-8444-555555556666";
  const convB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  try {
    // 1. Seed legacy jobs/*/meta.json (plus one corrupt dir that must be skipped safely)
    const job1Dir = path.join(stateDir, "jobs", "dsh-legacy-1");
    const job2Dir = path.join(stateDir, "jobs", "codex-legacy-2");
    const badDir = path.join(stateDir, "jobs", "corrupt-job");
    fs.mkdirSync(job1Dir, { recursive: true });
    fs.mkdirSync(job2Dir, { recursive: true });
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(job1Dir, "meta.json"),
      JSON.stringify({
        job_id: "dsh-legacy-1",
        executor: "dsh",
        status: "completed",
        origin_conversation_id: convA,
        created_at: 1_700_000_001,
        finished_at: 1_700_000_050,
        effective_cwd: stateDir,
        project_root: stateDir,
      }),
    );
    fs.writeFileSync(
      path.join(job2Dir, "meta.json"),
      JSON.stringify({
        job_id: "codex-legacy-2",
        executor: "codex",
        status: "running",
        pid: process.pid,
        origin_conversation_id: convB,
        created_at: 1_700_000_100,
        effective_cwd: stateDir,
        project_root: stateDir,
      }),
    );
    fs.writeFileSync(path.join(badDir, "meta.json"), "{not-json");

    // 2. Seed legacy brain_state.json
    fs.writeFileSync(
      path.join(stateDir, "brain_state.json"),
      JSON.stringify({
        version: 1,
        conversations: {
          [convA]: { conversation_id: convA, status: "running", updated_at: 1_700_000_200 },
          [convB]: { conversation_id: convB, status: "idle", updated_at: 1_700_000_150 },
        },
      }),
    );

    // 3. Seed legacy pending_completions.json
    fs.writeFileSync(
      path.join(stateDir, "pending_completions.json"),
      JSON.stringify({
        version: 1,
        items: [
          {
            id: "dsh-legacy-1",
            job_id: "dsh-legacy-1",
            conversation_id: convA,
            batch_id: "b1",
            task_title: "Legacy task",
            status: "completed",
            summary: "Migrated summary",
            message: "[Brawn] Legacy task done",
            created_at: 1_700_000_001,
            wake_deferred_at: 1_700_000_060,
            wake_deferred_reason: "user_moved_on",
            confirmed_at: null,
            confirmed_by: null,
          },
        ],
      }),
    );

    // 4. Seed legacy retention_rollups.json
    fs.writeFileSync(
      path.join(stateDir, "retention_rollups.json"),
      JSON.stringify({
        version: 1,
        conversations: {
          [convA]: {
            job_count: 3,
            completed_count: 2,
            failed_count: 1,
            canceled_count: 0,
            input_tokens: 12_000,
            cached_input_tokens: 8_000,
            net_new_input_tokens: 4_000,
            output_tokens: 1_500,
            tool_calls: 9,
            cost_usd: 0.04,
          },
          [GLOBAL_ROLLUP_KEY]: {
            job_count: 1,
            completed_count: 1,
            failed_count: 0,
            canceled_count: 0,
            input_tokens: 1_000,
            cached_input_tokens: 0,
            net_new_input_tokens: 1_000,
            output_tokens: 200,
            tool_calls: 1,
            cost_usd: 0.01,
          },
        },
        pruned_job_ids: ["old-job-1", "old-job-2"],
      }),
    );

    // First open triggers one-time transactional migration into brawn.db.
    const manager = new JobManager(stateDir);
    const metas = manager.loadAllMetas();
    assert.equal(metas.length, 2);
    assert.equal(getJobMeta(stateDir, "dsh-legacy-1")?.executor, "dsh");
    assert.equal(getJobMeta(stateDir, "codex-legacy-2")?.status, "running");
    assert.equal(manager.activeJobIds.has("codex-legacy-2"), true);
    assert.equal(manager.activeJobIds.has("dsh-legacy-1"), false);

    // Brain states migrated intact.
    const brains = readAllBrainHookStates(stateDir);
    assert.equal(brains.size, 2);
    assert.equal(readBrainHookState(stateDir, convA)?.status, "running");
    assert.equal(readBrainHookState(stateDir, convB)?.status, "idle");

    // Pending completions migrated intact.
    const pendingItems = readPendingCompletions(stateDir);
    assert.equal(pendingItems.length, 1);
    assert.equal(pendingItems[0]?.job_id, "dsh-legacy-1");
    assert.equal(pendingItems[0]?.summary, "Migrated summary");

    // Retention rollups migrated intact.
    const rollupA = readConversationRollup(stateDir, convA);
    assert.equal(rollupA?.job_count, 3);
    assert.equal(rollupA?.input_tokens, 12_000);
    const rollups = readRetentionRollups(stateDir);
    assert.deepEqual(rollups.pruned_job_ids, ["old-job-1", "old-job-2"]);
    assert.equal(rollups.conversations[GLOBAL_ROLLUP_KEY]?.job_count, 1);

    // Migration marker recorded; subsequent legacy disk edits do NOT re-import.
    assert.ok(getKv(stateDir, "migrated_json_v1"));
    fs.writeFileSync(
      path.join(stateDir, "jobs", "dsh-legacy-1", "meta.json"),
      JSON.stringify({ job_id: "dsh-legacy-1", status: "failed" }),
    );
    manager.dispose();
    assert.equal(getJobMeta(stateDir, "dsh-legacy-1")?.status, "completed");
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("stateDbRevision detects both same-connection and cross-connection WAL writes immediately", () => {
  const stateDir = tmp();
  try {
    assert.equal(stateDbRevision(stateDir), "");
    upsertJobMeta(stateDir, "j-local", { job_id: "j-local", status: "running" });
    const rev1 = stateDbRevision(stateDir);
    assert.ok(rev1.length > 0);

    // Same-connection write bumps local revision.
    upsertJobMeta(stateDir, "j-local", { job_id: "j-local", status: "completed" });
    const rev2 = stateDbRevision(stateDir);
    assert.notEqual(rev2, rev1);

    // Separate connection write bumps PRAGMA data_version.
    const ext = new DatabaseSync(stateDbPath(stateDir));
    try {
      ext
        .prepare("INSERT INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)")
        .run("j-ext", "completed", Date.now() / 1000, JSON.stringify({ job_id: "j-ext", status: "completed" }));
    } finally {
      ext.close();
    }
    const rev3 = stateDbRevision(stateDir);
    assert.notEqual(rev3, rev2);
    assert.equal(getJobMeta(stateDir, "j-ext")?.status, "completed");
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("empty jobs/<id>/ dir does not trigger premature DB creation; later valid meta.json migrates cleanly", () => {
  const stateDir = tmp();
  try {
    const emptyJobDir = path.join(stateDir, "jobs", "dsh-empty-first");
    fs.mkdirSync(emptyJobDir, { recursive: true });

    // Pure read sees no legacy JSON files and must NOT create brawn.db yet.
    assert.equal(getJobMeta(stateDir, "dsh-empty-first"), null);
    assert.equal(fs.existsSync(stateDbPath(stateDir)), false);

    // Once valid meta.json lands, the next read migrates it cleanly.
    fs.writeFileSync(
      path.join(emptyJobDir, "meta.json"),
      JSON.stringify({ job_id: "dsh-empty-first", status: "completed", created_at: 1_700_000_001 }),
    );
    assert.equal(getJobMeta(stateDir, "dsh-empty-first")?.status, "completed");
    assert.equal(fs.existsSync(stateDbPath(stateDir)), true);
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("malformed legacy meta.json is skipped without looping and auto-imports once replaced with valid JSON", () => {
  const stateDir = tmp();
  try {
    const goodDir = path.join(stateDir, "jobs", "good-1");
    const badDir = path.join(stateDir, "jobs", "transient-1");
    fs.mkdirSync(goodDir, { recursive: true });
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(
      path.join(goodDir, "meta.json"),
      JSON.stringify({ job_id: "good-1", status: "completed", created_at: 1_700_000_001 }),
    );
    const badPath = path.join(badDir, "meta.json");
    fs.writeFileSync(badPath, "{half-written");

    // First open imports valid job and tracks failed file signature without throwing.
    assert.equal(getJobMeta(stateDir, "good-1")?.status, "completed");
    assert.equal(getJobMeta(stateDir, "transient-1"), null);
    const revBefore = stateDbRevision(stateDir);

    // Repeated read while file is unchanged does NOT rewrite DB.
    assert.equal(getJobMeta(stateDir, "transient-1"), null);
    assert.equal(stateDbRevision(stateDir), revBefore);

    // Replace corrupt file with valid JSON (different size + mtime) -> auto-imported on next read.
    fs.writeFileSync(
      badPath,
      JSON.stringify({ job_id: "transient-1", status: "completed", created_at: 1_700_000_050 }),
    );
    const future = Date.now() / 1000 + 5;
    fs.utimesSync(badPath, future, future);

    assert.equal(getJobMeta(stateDir, "transient-1")?.status, "completed");
    const marker = getKv(stateDir, "migrated_json_v1") as Record<string, unknown>;
    assert.equal("failed" in marker, false, "failed list must clear once recovered");
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("init failure closes SQLite handle cleanly so stateDir can be removed immediately", () => {
  const stateDir = tmp();
  try {
    // Seed invalid non-SQLite bytes at brawn.db so PRAGMA/schema init throws.
    fs.writeFileSync(stateDbPath(stateDir), "not-a-valid-sqlite-database-header");
    assert.throws(() => openStateDb(stateDir, { create: true }));
    // Directory removal must succeed immediately without requiring closeStateDb.
    fs.rmSync(stateDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(stateDir), false);
  } finally {
    closeStateDb(stateDir);
    if (fs.existsSync(stateDir)) fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("two processes opening a brand-new brawn.db concurrently migrate cleanly without SQLITE_BUSY", async () => {
  const stateDir = tmp();
  const helperDir = tmp("brawn-race-worker-");
  try {
    for (let i = 0; i < 6; i += 1) {
      const dir = path.join(stateDir, "jobs", `race-job-${i}`);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "meta.json"),
        JSON.stringify({ job_id: `race-job-${i}`, status: "completed", created_at: 1_700_000_000 + i }),
      );
    }
    const bundledStateDb = path.join(helperDir, "state_db.mjs");
    await esbuild({
      entryPoints: [path.resolve(import.meta.dirname, "state_db.ts")],
      outfile: bundledStateDb,
      bundle: true,
      platform: "node",
      format: "esm",
      target: "node22",
      external: ["node:sqlite"],
      logLevel: "silent",
    });

    // Spawn independent Node processes racing to initialize & migrate the exact same stateDir.
    const workerScript = `
      import { openStateDb, listJobIds, upsertJobMeta, closeAllStateDbs } from ${JSON.stringify(bundledStateDb)};
      const stateDir = process.argv[1];
      const tag = process.argv[2];
      openStateDb(stateDir, { create: true });
      upsertJobMeta(stateDir, "proc-" + tag, { job_id: "proc-" + tag, status: "completed", created_at: 1700000100 });
      const ids = listJobIds(stateDir);
      closeAllStateDbs();
      process.stdout.write(JSON.stringify({ ok: true, count: ids.length }));
    `;
    const runWorker = (tag: string) =>
      new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(
          process.execPath,
          ["--input-type=module", "-e", workerScript, stateDir, tag],
          { stdio: ["ignore", "pipe", "pipe"] },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d.toString("utf8"); });
        child.stderr.on("data", (d) => { stderr += d.toString("utf8"); });
        child.on("close", (code) => resolve({ code, stdout, stderr }));
      });

    const results = await Promise.all(["a", "b", "c", "d"].map(runWorker));
    for (const [idx, res] of results.entries()) {
      assert.equal(res.code, 0, `worker ${idx} failed: ${res.stderr}`);
      assert.equal(JSON.parse(res.stdout).ok, true);
    }

    // All 6 legacy jobs + all 4 worker writes are present cleanly, zero duplicates.
    for (let i = 0; i < 6; i += 1) {
      assert.equal(getJobMeta(stateDir, `race-job-${i}`)?.status, "completed");
    }
    for (const tag of ["a", "b", "c", "d"]) {
      assert.equal(getJobMeta(stateDir, `proc-${tag}`)?.status, "completed");
    }
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});
