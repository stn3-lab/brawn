import { test } from "vitest";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { build as esbuild } from "esbuild";

import { readAllBrainHookStates, readBrainHookState, recordBrainIdle, recordBrainRunning } from "../cockpit/brain_state";
import { JobManager } from "../jobs/manager";
import { GLOBAL_ROLLUP_KEY, readConversationRollup, readRetentionRollups } from "../jobs/retention";
import { addPendingCompletion, readPendingCompletions } from "../wake/pending_completions";
import { beginWakeInflight, claimWakeInflight, consumeWakeInflight } from "./panel_session";
import {
  checkpointStateDb,
  closeStateDb,
  getConversationStateRow,
  getJobMeta,
  getKv,
  getStateDbHealth,
  hasOpenStateDb,
  listConversationStateIds,
  mutateKv,
  openStateDb,
  setKv,
  setStateDbDiagnosticReporter,
  stateDbPath,
  stateDbRevision,
  updateConversationStateRow,
  upsertJobMeta,
  withStateDbTransaction,
} from "./state_db";

function tmp(prefix = "brawn-state-db-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("brawn.db persists jobs, brain_states, pending_completions, conversation_states, and kv_store across restarts", () => {
  const stateDir = tmp();
  const convA = "11111111-2222-4333-8444-555555556666";
  const convB = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  try {
    upsertJobMeta(stateDir, "dsh-job-1", {
      job_id: "dsh-job-1",
      executor: "dsh",
      status: "completed",
      origin_conversation_id: convA,
      created_at: 1_700_000_001,
      finished_at: 1_700_000_050,
      effective_cwd: stateDir,
      project_root: stateDir,
    });
    upsertJobMeta(stateDir, "codex-job-2", {
      job_id: "codex-job-2",
      executor: "codex",
      status: "running",
      pid: process.pid,
      origin_conversation_id: convB,
      created_at: 1_700_000_100,
      effective_cwd: stateDir,
      project_root: stateDir,
    });
    recordBrainRunning(stateDir, convA, 1_700_000_200);
    recordBrainIdle(stateDir, convB, 1_700_000_150);
    addPendingCompletion(stateDir, {
      id: "dsh-job-1",
      job_id: "dsh-job-1",
      conversation_id: convA,
      batch_id: "b1",
      task_title: "Persisted task",
      status: "completed",
      summary: "Persisted summary",
      message: "[Brawn] Persisted task done",
      created_at: 1_700_000_001,
      wake_deferred_at: 1_700_000_060,
      wake_deferred_reason: "user_moved_on",
      confirmed_at: null,
      confirmed_by: null,
    });
    setKv(stateDir, "retention_rollups", {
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
    });
    assert.equal(updateConversationStateRow(stateDir, convA, () => ({ fully_idle: true, at: 1_700_000_300 })), true);
    setKv(stateDir, "custom_key", { flag: true });

    // Close handles to verify full disk WAL durability on reopen.
    closeStateDb(stateDir);

    const manager = new JobManager(stateDir);
    const metas = manager.loadAllMetas();
    assert.equal(metas.length, 2);
    assert.equal(getJobMeta(stateDir, "dsh-job-1")?.executor, "dsh");
    assert.equal(getJobMeta(stateDir, "codex-job-2")?.status, "running");
    assert.equal(manager.activeJobIds.has("codex-job-2"), true);
    assert.equal(manager.activeJobIds.has("dsh-job-1"), false);

    const brains = readAllBrainHookStates(stateDir);
    assert.equal(brains.size, 2);
    assert.equal(readBrainHookState(stateDir, convA)?.status, "running");
    assert.equal(readBrainHookState(stateDir, convB)?.status, "idle");

    const pendingItems = readPendingCompletions(stateDir);
    assert.equal(pendingItems.length, 1);
    assert.equal(pendingItems[0]?.job_id, "dsh-job-1");
    assert.equal(pendingItems[0]?.summary, "Persisted summary");

    const rollupA = readConversationRollup(stateDir, convA);
    assert.equal(rollupA?.job_count, 3);
    assert.equal(rollupA?.input_tokens, 12_000);
    const rollups = readRetentionRollups(stateDir);
    assert.deepEqual(rollups.pruned_job_ids, ["old-job-1", "old-job-2"]);
    assert.equal(rollups.conversations[GLOBAL_ROLLUP_KEY]?.job_count, 1);

    assert.deepEqual(getConversationStateRow(stateDir, convA), { fully_idle: true, at: 1_700_000_300 });
    assert.deepEqual(listConversationStateIds(stateDir), [convA]);
    assert.deepEqual(getKv(stateDir, "custom_key"), { flag: true });
    manager.dispose();
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("stateDbRevision detects same-connection, conversation_states, kv_store, and cross-connection WAL writes", () => {
  const stateDir = tmp();
  try {
    assert.equal(stateDbRevision(stateDir), "");
    upsertJobMeta(stateDir, "j-local", { job_id: "j-local", status: "running" });
    const rev1 = stateDbRevision(stateDir);
    assert.ok(rev1.length > 0);

    // Same-connection job write bumps local revision.
    upsertJobMeta(stateDir, "j-local", { job_id: "j-local", status: "completed" });
    const rev2 = stateDbRevision(stateDir);
    assert.notEqual(rev2, rev1);

    // Conversation state & KV writes bump local revision; no-op updates do not.
    updateConversationStateRow(stateDir, "conv-rev", () => ({ fully_idle: true }));
    const rev3 = stateDbRevision(stateDir);
    assert.notEqual(rev3, rev2);

    assert.equal(updateConversationStateRow(stateDir, "conv-rev", () => null), false);
    assert.equal(stateDbRevision(stateDir), rev3);

    setKv(stateDir, "rev_probe", { n: 1 });
    const rev4 = stateDbRevision(stateDir);
    assert.notEqual(rev4, rev3);

    mutateKv(stateDir, "rev_probe", (cur) => ({ value: cur, changed: false, result: null }));
    assert.equal(stateDbRevision(stateDir), rev4);

    // Separate connection write bumps PRAGMA data_version.
    const ext = new DatabaseSync(stateDbPath(stateDir));
    try {
      ext
        .prepare("INSERT INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)")
        .run("j-ext", "completed", Date.now() / 1000, JSON.stringify({ job_id: "j-ext", status: "completed" }));
    } finally {
      ext.close();
    }
    const rev5 = stateDbRevision(stateDir);
    assert.notEqual(rev5, rev4);
    assert.equal(getJobMeta(stateDir, "j-ext")?.status, "completed");
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("pure reads and createIfMissing:false mutations never create brawn.db prematurely", () => {
  const stateDir = tmp();
  try {
    assert.equal(getJobMeta(stateDir, "missing-job"), null);
    assert.equal(getKv(stateDir, "missing-key"), null);
    assert.equal(getConversationStateRow(stateDir, "conv-x"), null);
    assert.equal(
      mutateKv(stateDir, "missing-key", () => ({ value: { a: 1 }, changed: false, result: "noop" }), { createIfMissing: false }),
      "noop",
    );
    assert.equal(fs.existsSync(stateDbPath(stateDir)), false);
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("rolled-back transactions never advance stateDbRevision and failed wake lease writes never issue phantom tokens", () => {
  const stateDir = tmp();
  try {
    setKv(stateDir, "seed", { v: 1 });
    const revBefore = stateDbRevision(stateDir);

    // A transaction that writes a row and then throws rolls back and does NOT bump revision.
    assert.throws(() => {
      withStateDbTransaction(stateDir, (db) => {
        db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)")
          .run("aborted_key", JSON.stringify({ v: 99 }), Date.now() / 1000);
        throw new Error("simulated failure before commit");
      });
    }, /simulated failure/);
    assert.equal(getKv(stateDir, "aborted_key"), null);
    assert.equal(stateDbRevision(stateDir), revBefore);

    // A read-only transaction with zero mutations does NOT bump revision either.
    withStateDbTransaction(stateDir, (db) => {
      db.prepare("SELECT key FROM kv_store WHERE key = ?").get("seed");
    });
    assert.equal(stateDbRevision(stateDir), revBefore);

    // Simulate a SQLite commit/write abort on kv_store via a trigger: claimWakeInflight &
    // beginWakeInflight must NOT return a phantom token and stateDbRevision must not advance.
    const db = openStateDb(stateDir)!;
    db.exec(
      "CREATE TEMP TRIGGER block_wake_inflight BEFORE INSERT ON kv_store " +
        "WHEN NEW.key = 'wake_inflight' BEGIN SELECT RAISE(ABORT, 'write_aborted'); END;",
    );
    const failedClaim = claimWakeInflight(stateDir, "conv-fail", 1_700_000_000);
    assert.deepEqual(failedClaim, { claimed: false, token: null, reason: "invalid" });
    assert.equal(beginWakeInflight(stateDir, "conv-fail", 1_700_000_000), null);
    assert.equal(stateDbRevision(stateDir), revBefore);
    assert.equal(consumeWakeInflight(stateDir, "conv-fail", 1_700_000_000), false);

    // Once the abort trigger is dropped, committing a lease succeeds and bumps revision.
    db.exec("DROP TRIGGER block_wake_inflight;");
    const okClaim = claimWakeInflight(stateDir, "conv-fail", 1_700_000_000);
    assert.equal(okClaim.claimed, true);
    assert.ok(okClaim.token);
    assert.notEqual(stateDbRevision(stateDir), revBefore);
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("read-only init failure closes SQLite handle cleanly so stateDir can be removed immediately", () => {
  const stateDir = tmp();
  try {
    // Seed invalid non-SQLite bytes at brawn.db so read-only open/query throws.
    fs.writeFileSync(stateDbPath(stateDir), "not-a-valid-sqlite-database-header");
    assert.throws(() => {
      const db = openStateDb(stateDir, { readOnly: true });
      db?.prepare("SELECT 1 FROM kv_store LIMIT 1").get();
    });
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(stateDir), false);
  } finally {
    closeStateDb(stateDir);
    if (fs.existsSync(stateDir)) fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("read-only corrupt open throws in getCachedEntry and never leaks a handle into DB_CACHE", () => {
  const stateDir = tmp();
  try {
    fs.writeFileSync(stateDbPath(stateDir), "not-a-valid-sqlite-database-header");
    // Both calls must throw (a leaked cached entry would make the second return silently).
    assert.throws(() => openStateDb(stateDir, { readOnly: true }));
    assert.throws(() => openStateDb(stateDir, { readOnly: true }));
    assert.equal(hasOpenStateDb(stateDir), false);
    fs.rmSync(stateDir, { recursive: true, force: true });
    assert.equal(fs.existsSync(stateDir), false);
  } finally {
    closeStateDb(stateDir);
    if (fs.existsSync(stateDir)) fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

// Windows NTFS forbids renaming an open DB file in-process; the remaining
// corruption/quarantine coverage still runs on Windows.
test.skipIf(process.platform === "win32")("cached handles reopen when the DB file identity (dev/ino) changes after quarantine", () => {
  const getEntryStateDir = tmp();
  const checkpointStateDir = tmp();
  const swapDb = (stateDir: string): string => {
    const dbPath = stateDbPath(stateDir);
    const backup = `${dbPath}.quarantined`;
    fs.renameSync(dbPath, backup);
    for (const suffix of ["-wal", "-shm"]) {
      const src = `${dbPath}${suffix}`;
      if (fs.existsSync(src)) fs.renameSync(src, `${backup}${suffix}`);
    }
    return dbPath;
  };
  try {
    // getCachedEntry: identity change closes the stale handle and opens the replacement.
    upsertJobMeta(getEntryStateDir, "before-swap", { job_id: "before-swap", status: "completed" });
    const oldEntryStat = fs.statSync(stateDbPath(getEntryStateDir));
    assert.ok(openStateDb(getEntryStateDir));
    const replacementPath = swapDb(getEntryStateDir);
    const replacement = new DatabaseSync(replacementPath);
    replacement.exec(
      "CREATE TABLE jobs (job_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, meta_json TEXT NOT NULL);",
    );
    replacement
      .prepare("INSERT INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)")
      .run(
        "after-swap",
        "completed",
        Date.now() / 1000,
        JSON.stringify({ job_id: "after-swap", status: "completed" }),
      );
    replacement.close();
    assert.notEqual(fs.statSync(replacementPath).ino, oldEntryStat.ino);
    assert.equal(getJobMeta(getEntryStateDir, "after-swap")?.status, "completed");
    assert.equal(getJobMeta(getEntryStateDir, "before-swap"), null);

    // checkpointStateDb: a stale cached handle must be closed and reopened so the
    // checkpoint lands on the replacement file (and flushes its WAL).
    upsertJobMeta(checkpointStateDir, "seed", { job_id: "seed", status: "completed" });
    const oldCheckpointStat = fs.statSync(stateDbPath(checkpointStateDir));
    const checkpointReplacementPath = swapDb(checkpointStateDir);
    const replacementConn = new DatabaseSync(checkpointReplacementPath);
    try {
      replacementConn.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      replacementConn.exec(
        "CREATE TABLE kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at REAL NOT NULL);",
      );
      const insert = replacementConn.prepare(
        "INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)",
      );
      for (let i = 0; i < 40; i += 1) {
        insert.run(`k${i}`, JSON.stringify({ i, pad: "x".repeat(64) }), Date.now() / 1000);
      }
      assert.notEqual(fs.statSync(checkpointReplacementPath).ino, oldCheckpointStat.ino);
      const walBefore = fs.statSync(`${checkpointReplacementPath}-wal`).size;
      assert.ok(walBefore > 0);
      const cp = checkpointStateDb(checkpointStateDir, "TRUNCATE");
      assert.ok(cp !== null);
      assert.equal(cp.busy, 0);
      // A stale handle would checkpoint the quarantined file and leave the
      // replacement WAL untouched; truncation proves the handle was reopened.
      assert.equal(fs.statSync(`${checkpointReplacementPath}-wal`).size, 0);
    } finally {
      replacementConn.close();
    }
  } finally {
    closeStateDb(getEntryStateDir);
    closeStateDb(checkpointStateDir);
    fs.rmSync(getEntryStateDir, { recursive: true, force: true });
    fs.rmSync(checkpointStateDir, { recursive: true, force: true });
  }
});

test("corrupt brawn.db is quarantined on writable open, recreated cleanly, and reported in health + checkpoint", () => {
  const stateDir = tmp();
  const events: Array<{ op: string; message: string }> = [];
  setStateDbDiagnosticReporter((event) => events.push(event));
  try {
    fs.writeFileSync(stateDbPath(stateDir), "not-a-valid-sqlite-database-header");
    fs.writeFileSync(`${stateDbPath(stateDir)}-wal`, "stale-wal-bytes");

    // Read-only health check before writable open surfaces corruption.
    assert.equal(getStateDbHealth(stateDir).status, "corrupt");

    // Writable open quarantines the corrupt files and rebuilds a healthy DB.
    upsertJobMeta(stateDir, "recovered-job", { job_id: "recovered-job", status: "completed" });
    assert.equal(getJobMeta(stateDir, "recovered-job")?.status, "completed");

    const files = fs.readdirSync(stateDir);
    assert.ok(files.some((name) => name.startsWith("brawn.db.corrupt.")));
    assert.ok(files.some((name) => name.startsWith("brawn.db-wal.corrupt.")));

    const health = getStateDbHealth(stateDir);
    assert.equal(health.status, "recovered");
    assert.ok(health.last_recovery?.backup_name.startsWith("brawn.db.corrupt."));
    assert.ok(events.some((e) => e.op === "state_db.quarantine"));

    const cp = checkpointStateDb(stateDir, "TRUNCATE");
    assert.ok(cp !== null);
    assert.equal(cp.busy, 0);
    assert.ok(getStateDbHealth(stateDir).last_checkpoint_at);
  } finally {
    setStateDbDiagnosticReporter(null);
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test("four processes opening and writing a brand-new brawn.db concurrently succeed without SQLITE_BUSY", async () => {
  const stateDir = tmp();
  const helperDir = tmp("brawn-race-worker-");
  try {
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

    // Spawn independent Node processes racing to initialize and transact on the exact same stateDir.
    const workerScript = `
      import {
        openStateDb,
        listJobIds,
        upsertJobMeta,
        updateConversationStateRow,
        mutateKv,
        closeAllStateDbs,
      } from ${JSON.stringify(pathToFileURL(bundledStateDb).href)};
      const stateDir = process.argv[1];
      const tag = process.argv[2];
      openStateDb(stateDir, { create: true });
      upsertJobMeta(stateDir, "proc-" + tag, { job_id: "proc-" + tag, status: "completed", created_at: 1700000100 });
      updateConversationStateRow(stateDir, "shared-conv", () => ({ ["w_" + tag]: true }));
      mutateKv(stateDir, "shared_counter", (cur) => {
        const list = Array.isArray(cur) ? cur : [];
        return { value: [...list, tag], changed: true, result: null };
      });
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

    for (const tag of ["a", "b", "c", "d"]) {
      assert.equal(getJobMeta(stateDir, `proc-${tag}`)?.status, "completed");
    }
    const conv = getConversationStateRow(stateDir, "shared-conv");
    assert.deepEqual(conv, { w_a: true, w_b: true, w_c: true, w_d: true });
    const tags = getKv(stateDir, "shared_counter") as string[];
    assert.deepEqual([...tags].sort(), ["a", "b", "c", "d"]);
  } finally {
    closeStateDb(stateDir);
    fs.rmSync(stateDir, { recursive: true, force: true });
    fs.rmSync(helperDir, { recursive: true, force: true });
  }
});
