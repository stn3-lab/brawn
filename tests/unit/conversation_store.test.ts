import { test } from "vitest";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import { verifyWakeDelivery } from "../../src/wake/tick";
import {
  conversationStoreCapabilities,
  isNodeSqliteAvailable,
  readConversationDbHead,
  readConversationStepHead,
} from "../../src/adapters/agy/conversation_store";
import { rmWithRetry } from "../../src/shared/utils";

const CONVERSATION = "99999999-9999-4999-8999-999999999999";
const require = createRequire(import.meta.url);

interface SqliteDatabase {
  exec(sql: string): void;
  close(): void;
}

type DatabaseSyncConstructor = new (path: string) => SqliteDatabase;

function loadDatabaseSync(): DatabaseSyncConstructor | null {
  try {
    const module = require("node:sqlite") as {
      DatabaseSync?: DatabaseSyncConstructor;
    };
    return module.DatabaseSync ?? null;
  } catch {
    return null;
  }
}

const DatabaseSync = loadDatabaseSync();

function tmp(prefix = "brawn-store-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanup(...dirs: string[]): void {
  for (const dir of dirs) {
    try {
      rmWithRetry(dir);
    } catch {
      // ignore
    }
  }
}

function createDb(dbPath: string): void {
  if (!DatabaseSync) return;
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE steps (idx integer, step_payload blob, PRIMARY KEY (idx))");
    db.exec("INSERT INTO steps (idx, step_payload) VALUES (0, 'a'), (1, 'b')");
  } finally {
    db.close();
  }
}

function createDbViaCli(dbPath: string): boolean {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const result = spawnSync(
    "sqlite3",
    [
      dbPath,
      "CREATE TABLE steps (idx integer, step_payload blob, PRIMARY KEY (idx));",
      "INSERT INTO steps (idx, step_payload) VALUES (0, 'a'), (1, 'b');",
    ],
    {
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  return !result.error && result.status === 0;
}

test("sqlite capability diagnostics never throw", () => {
  const capabilities = conversationStoreCapabilities();
  assert.equal(typeof capabilities.nodeSqlite, "boolean");
  assert.equal(capabilities.nodeSqlite, isNodeSqliteAvailable());
  assert.equal(capabilities.nodeSqlite, DatabaseSync !== null);
  assert.ok(["node:sqlite", "sqlite3", "disabled"].includes(capabilities.mode));
});

test.skipIf(DatabaseSync === null)(
  "DB probe distinguishes absent, available, and unreadable files",
  () => {
    if (!DatabaseSync) return;
    const base = tmp();
    try {
      const missing = path.join(base, "conversations", "missing.db");
      assert.equal(readConversationDbHead(missing).state, "absent");

      const good = path.join(base, "conversations", "good.db");
      createDb(good);
      const available = readConversationDbHead(good);
      assert.equal(available.state, "available");
      assert.equal(available.reader, "node:sqlite");
      assert.equal(available.stepCount, 2);
      assert.equal(available.maxStepIndex, 1);

      const corrupt = path.join(base, "conversations", "corrupt.db");
      fs.writeFileSync(corrupt, "definitely not sqlite");
      const unreadable = readConversationDbHead(corrupt);
      assert.equal(unreadable.state, "unreadable");
      assert.equal(unreadable.available, false);
    } finally {
      cleanup(base);
    }
  },
);

test("disabling node:sqlite uses the CLI fallback or a graceful disabled result", () => {
  const capabilities = conversationStoreCapabilities();
  const base = tmp();
  try {
    const good = path.join(base, "conversations", "good.db");
    if (capabilities.sqliteCli) {
      assert.equal(createDbViaCli(good), true, "sqlite3 fixture creation failed");
      const degraded = readConversationDbHead(good, false, true);
      assert.notEqual(degraded.reader, "node:sqlite");
      assert.equal(degraded.reader, "sqlite3");
      assert.equal(degraded.state, "available");
      assert.equal(degraded.available, true);
      assert.equal(degraded.stepCount, 2);
    } else {
      fs.mkdirSync(path.dirname(good), { recursive: true });
      fs.writeFileSync(good, "not sqlite");
      const degraded = readConversationDbHead(good, false, true);
      assert.notEqual(degraded.reader, "node:sqlite");
      assert.equal(degraded.state, "unreadable");
      assert.equal(degraded.reader, null);
      assert.equal(degraded.available, false);
      assert.match(String(degraded.error), /unavailable/);
    }
  } finally {
    cleanup(base);
  }
});

test("an unreadable DB with no transcript fallback is never verified", async () => {
  const base = tmp();
  try {
    const dbPath = path.join(base, "conversations", `${CONVERSATION}.db`);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "not sqlite");
    const baseline = readConversationStepHead(CONVERSATION, { agyDataDir: base });
    assert.equal(baseline.db.state, "unreadable");
    const result = await verifyWakeDelivery({
      conversationId: CONVERSATION,
      wakeToken: "gmw-feedface",
      baseline,
      hostDataDir: base,
      timeoutMs: 20,
      pollMs: 5,
    });
    assert.equal(result.verified, false);
    assert.match(result.reason, /db_unreadable/);
  } finally {
    cleanup(base);
  }
});

test("an unreadable DB verified by transcript advancement is accepted", async () => {
  const base = tmp();
  try {
    const dbPath = path.join(base, "conversations", `${CONVERSATION}.db`);
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    fs.writeFileSync(dbPath, "not sqlite");
    const transcript = path.join(
      base,
      "brain",
      CONVERSATION,
      ".system_generated",
      "logs",
      "transcript.jsonl",
    );
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, `${JSON.stringify({ step_index: 0 })}\n`);
    const baseline = readConversationStepHead(CONVERSATION, { agyDataDir: base });
    assert.equal(baseline.db.state, "unreadable");
    assert.equal(baseline.transcript.available, true);
    // Grow the transcript while polling.
    const timer = setTimeout(() => {
      fs.appendFileSync(transcript, `${JSON.stringify({ step_index: 1 })}\n`);
    }, 10);
    const result = await verifyWakeDelivery({
      conversationId: CONVERSATION,
      wakeToken: "gmw-feedface",
      baseline,
      hostDataDir: base,
      timeoutMs: 200,
      pollMs: 10,
    });
    clearTimeout(timer);
    assert.equal(result.verified, true);
    assert.equal(result.reason, "transcript_advanced_after_unreadable_db");
  } finally {
    cleanup(base);
  }
});
