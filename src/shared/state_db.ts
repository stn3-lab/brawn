// Unified zero-native `node:sqlite` WAL store (`<stateDir>/brawn.db`).
//
// Consolidates jobs metadata, brain hook states, pending completions,
// per-conversation state, and key-value runtime state into one ACID store.

import * as fs from "node:fs";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";

import {
  PRIVATE_DIR_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  isDict,
  renameWithRetry,
  safeRealpath,
} from "./utils";
import { migrateLegacyStateDirIfNeeded } from "./constants";
import { requireNodeSqliteDatabaseSync } from "./node_runtime";

type Dict = Record<string, any>;
export interface JobMetaRow { job_id: string; status: string; updated_at: number; meta: Dict }
export interface BrainStateRow { conversation_id: string; status: string; updated_at: number; payload_json: string }
export interface StateDbRecoveryRecord {
  quarantined_at: string;
  reason: string;
  backup_name: string;
}
export interface StateDbHealth {
  status: "ok" | "recovered" | "unopened" | "corrupt";
  wal_bytes: number;
  last_recovery: StateDbRecoveryRecord | null;
  last_checkpoint_at: string | null;
}
export interface StateDbCheckpointResult {
  busy: number;
  log: number;
  checkpointed: number;
}
export interface StateDbDiagnosticEvent {
  op: string;
  message: string;
}
interface CachedDb {
  db: DatabaseSync;
  dbPath: string;
  dev: number;
  ino: number;
  localWriteSeq: number;
  lastCheckpointAt: string | null;
}

export const STATE_DB_FILENAME = "brawn.db";
const STATE_DB_RECOVERY_KEY = "__state_db_recovery__";
const DB_CACHE = new Map<string, CachedDb>();
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let exitHookRegistered = false;
let diagnosticReporter: ((event: StateDbDiagnosticEvent) => void) | null = null;

/** Register a lightweight diagnostic sink for recoverable SQLite/storage errors. */
export function setStateDbDiagnosticReporter(
  reporter: ((event: StateDbDiagnosticEvent) => void) | null,
): void {
  diagnosticReporter = reporter;
}

/** Report a recoverable storage error without blocking callers. */
export function reportStateDbDiagnostic(op: string, error: unknown): void {
  if (!diagnosticReporter) return;
  const message = error instanceof Error ? error.message : String(error ?? "unknown error");
  try {
    diagnosticReporter({ op, message: message.slice(0, 300) });
  } catch {
    // Diagnostic sinks must never disrupt storage callers.
  }
}

const SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, meta_json TEXT NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);" +
  "CREATE TABLE IF NOT EXISTS brain_states (conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, payload_json TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS pending_completions (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS idx_pending_conv ON pending_completions(conversation_id);" +
  "CREATE TABLE IF NOT EXISTS conversation_states (conversation_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, updated_at REAL NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at REAL NOT NULL);";

const canonicalDir = (stateDir: string): string => safeRealpath(path.resolve(stateDir));
const cacheKey = (dir: string, readOnly: boolean): string => `${readOnly ? "ro:" : "rw:"}${dir}`;
const normalizeStatus = (meta: Dict): string => String(meta.status ?? "unknown").trim().toLowerCase() || "unknown";
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { errcode?: unknown; message?: unknown };
  const code = Number(err.errcode);
  return code === 5 || code === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database is busy/i.test(String(err.message ?? ""));
}

function isSqliteCorrupt(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { errcode?: unknown; message?: unknown };
  const code = Number(err.errcode);
  return (
    code === 11 ||
    code === 26 ||
    /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database|file is encrypted/i.test(
      String(err.message ?? ""),
    )
  );
}

function quickCheckResult(db: DatabaseSync): string | null {
  const row = db.prepare("PRAGMA quick_check(1)").get() as Record<string, unknown> | undefined;
  if (!row) return null;
  const firstVal = Object.values(row)[0];
  return typeof firstVal === "string" ? firstVal.trim() : null;
}

function quarantineCorruptDbFiles(dbPath: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const baseName = `${path.basename(dbPath)}.corrupt.${stamp}`;
  for (const suffix of ["", "-wal", "-shm"]) {
    const src = `${dbPath}${suffix}`;
    if (!fs.existsSync(src)) continue;
    const dest = path.join(path.dirname(dbPath), `${path.basename(dbPath)}${suffix}.corrupt.${stamp}`);
    try {
      renameWithRetry(src, dest, { retries: 4, delayMs: 25 });
    } catch {
      try { fs.rmSync(src, { force: true }); } catch { /* ignore */ }
    }
  }
  return baseName;
}

function initWritableDb(db: DatabaseSync, dbPath: string, verifyIntegrity: boolean): void {
  applyPrivateFileMode(dbPath);
  withBusyRetry(() => {
    db.exec("PRAGMA busy_timeout = 5000;");
    if (verifyIntegrity) {
      const check = quickCheckResult(db);
      if (check && check.toLowerCase() !== "ok") {
        throw Object.assign(new Error(`SQLite quick_check failed: ${check}`), { errcode: 11 });
      }
    }
    db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    db.exec(SCHEMA_SQL);
  });
}

/**
 * Cheap read-only corruption probe used before a writable open. A failed
 * writable open closes SQLite and can discard stale `-wal` files before we can
 * quarantine them; probing read-only first keeps the corruption evidence intact.
 */
function probeCorruptReadOnly(dbPath: string): Error | null {
  let probe: DatabaseSync | null = null;
  try {
    const DatabaseSyncCtor = requireNodeSqliteDatabaseSync();
    probe = new DatabaseSyncCtor(dbPath, { readOnly: true });
    probe.exec("PRAGMA busy_timeout = 5000;");
    probe.prepare("PRAGMA schema_version").get();
    return null;
  } catch (error) {
    return isSqliteCorrupt(error)
      ? error instanceof Error
        ? error
        : new Error(String(error))
      : null;
  } finally {
    try { probe?.close(); } catch { /* ignore */ }
  }
}

function recoverCorruptDb(
  dir: string,
  dbPath: string,
  reason: string,
): { db: DatabaseSync; record: StateDbRecoveryRecord } {
  // Close any sibling read-only handle before quarantining files (required on Windows).
  closeByKey(cacheKey(dir, true));
  const backupName = quarantineCorruptDbFiles(dbPath);
  const record: StateDbRecoveryRecord = {
    quarantined_at: new Date().toISOString(),
    reason: reason.slice(0, 240),
    backup_name: backupName,
  };
  reportStateDbDiagnostic("state_db.quarantine", `${reason} -> ${backupName}`);
  const DatabaseSyncCtor = requireNodeSqliteDatabaseSync();
  const db = new DatabaseSyncCtor(dbPath);
  try {
    initWritableDb(db, dbPath, false);
    db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)")
      .run(STATE_DB_RECOVERY_KEY, JSON.stringify(record), Date.now() / 1000);
  } catch (reopenErr) {
    try { db.close(); } catch { /* ignore */ }
    throw reopenErr;
  }
  return { db, record };
}

function withBusyRetry<T>(fn: () => T, maxAttempts = 25): T {
  let delayMs = 8;
  for (let attempt = 1; ; attempt += 1) {
    try { return fn(); } catch (error) {
      if (attempt >= maxAttempts || !isSqliteBusy(error)) throw error;
      Atomics.wait(SLEEP_BUF, 0, 0, delayMs);
      delayMs = Math.min(80, Math.round(delayMs * 1.4));
    }
  }
}

export const stateDbPath = (stateDir: string): string => path.join(canonicalDir(stateDir), STATE_DB_FILENAME);

export function jobIdFromDir(jobDir: string): { stateDir: string; jobId: string } {
  const resolved = path.resolve(jobDir);
  return { stateDir: path.dirname(path.dirname(resolved)), jobId: path.basename(resolved) };
}

function closeByKey(key: string): void {
  const entry = DB_CACHE.get(key);
  if (!entry) return;
  DB_CACHE.delete(key);
  try { entry.db.close(); } catch { /* ignore */ }
}

function statFileIdentity(dbPath: string): { dev: number; ino: number } | null {
  try {
    const stat = fs.statSync(dbPath);
    return { dev: stat.dev, ino: stat.ino };
  } catch {
    return null;
  }
}

function entryMatchesFile(entry: CachedDb): boolean {
  const current = statFileIdentity(entry.dbPath);
  return current !== null && current.dev === entry.dev && current.ino === entry.ino;
}

/** Close any cached SQLite handle for `stateDir` (prevents Windows EBUSY on temp cleanup). */
export function closeStateDb(stateDir: string): void {
  const dir = canonicalDir(stateDir);
  closeByKey(cacheKey(dir, false));
  closeByKey(cacheKey(dir, true));
}

/** Close cached SQLite handles whose database file lives at or under `rootPath`. */
export function closeStateDbsUnder(rootPath: string): void {
  const root = canonicalDir(rootPath);
  const normalize = (value: string): string =>
    process.platform === "win32" ? value.toLowerCase() : value;
  const normalizedRoot = normalize(root);
  const rootPrefix = normalizedRoot.endsWith(path.sep)
    ? normalizedRoot
    : `${normalizedRoot}${path.sep}`;
  for (const [key, entry] of [...DB_CACHE.entries()]) {
    const dbPath = normalize(entry.dbPath);
    if (dbPath === normalizedRoot || dbPath.startsWith(rootPrefix)) {
      closeByKey(key);
    }
  }
}

/** Whether this process holds a writable or read-only cached handle for `stateDir`. */
export function hasOpenStateDb(stateDir: string): boolean {
  const dir = canonicalDir(stateDir);
  return DB_CACHE.has(cacheKey(dir, false)) || DB_CACHE.has(cacheKey(dir, true));
}

/** Close every cached SQLite handle in this process. */
export function closeAllStateDbs(): void {
  for (const key of [...DB_CACHE.keys()]) closeByKey(key);
}

function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  withBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
  try {
    const out = fn();
    withBusyRetry(() => db.exec("COMMIT"));
    return out;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw error;
  }
}

function getCachedEntry(stateDir: string, options: { create?: boolean; readOnly?: boolean } = {}): CachedDb | null {
  const dir = canonicalDir(stateDir);
  const dbPath = path.join(dir, STATE_DB_FILENAME);
  const readOnly = options.readOnly === true;
  const key = cacheKey(dir, readOnly);
  const existing = DB_CACHE.get(key);
  if (existing) {
    if (entryMatchesFile(existing)) return existing;
    closeByKey(key);
  }
  try {
    migrateLegacyStateDirIfNeeded(stateDir);
  } catch {
    // Legacy migration is best-effort and must never block DB access.
  }
  const dbExists = fs.existsSync(dbPath);
  if (!dbExists && (readOnly || !options.create)) return null;
  if (!readOnly) { fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE }); applyPrivateDirMode(dir); }
  if (!exitHookRegistered) { exitHookRegistered = true; process.once("exit", closeAllStateDbs); }
  let db: DatabaseSync;
  let recoveredRecord: StateDbRecoveryRecord | null = null;
  const DatabaseSyncCtor = requireNodeSqliteDatabaseSync();
  if (readOnly) {
    db = new DatabaseSyncCtor(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 5000;");
      db.prepare("PRAGMA schema_version").get();
    } catch (err) {
      try { db.close(); } catch { /* ignore */ }
      throw err;
    }
  } else {
    const preflightError = dbExists ? probeCorruptReadOnly(dbPath) : null;
    if (preflightError) {
      const recovered = recoverCorruptDb(dir, dbPath, preflightError.message);
      db = recovered.db;
      recoveredRecord = recovered.record;
    } else {
      try {
        db = new DatabaseSyncCtor(dbPath);
        try {
          initWritableDb(db, dbPath, dbExists);
        } catch (err) {
          try { db.close(); } catch { /* ignore */ }
          throw err;
        }
      } catch (err) {
        if (!dbExists || !isSqliteCorrupt(err)) {
          throw err;
        }
        const recovered = recoverCorruptDb(
          dir,
          dbPath,
          err instanceof Error ? err.message : String(err),
        );
        db = recovered.db;
        recoveredRecord = recovered.record;
      }
    }
  }
  const identity = statFileIdentity(dbPath);
  if (identity === null) {
    try { db.close(); } catch { /* ignore */ }
    throw new Error(`State DB disappeared during open: ${dbPath}`);
  }
  const entry: CachedDb = {
    db,
    dbPath,
    dev: identity.dev,
    ino: identity.ino,
    localWriteSeq: recoveredRecord ? 1 : 0,
    lastCheckpointAt: null,
  };
  DB_CACHE.set(key, entry);
  return entry;
}

/** Run a WAL checkpoint on an open writable state DB without creating one. */
export function checkpointStateDb(
  stateDir: string,
  mode: "PASSIVE" | "TRUNCATE" = "PASSIVE",
): StateDbCheckpointResult | null {
  const dir = canonicalDir(stateDir);
  const key = cacheKey(dir, false);
  let entry = DB_CACHE.get(key);
  if (entry && !entryMatchesFile(entry)) {
    closeByKey(key);
    entry = getCachedEntry(stateDir, { create: false }) ?? undefined;
  }
  if (!entry || !fs.existsSync(entry.dbPath)) {
    return null;
  }
  try {
    const row = entry.db.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as
      | { busy?: number; log?: number; checkpointed?: number }
      | undefined;
    entry.lastCheckpointAt = new Date().toISOString();
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0),
    };
  } catch (error) {
    reportStateDbDiagnostic(`state_db.checkpoint.${mode.toLowerCase()}`, error);
    return null;
  }
}

/** Inspect WAL size and corruption-quarantine status for diagnostics & doctor. */
export function getStateDbHealth(stateDir: string): StateDbHealth {
  const dir = canonicalDir(stateDir);
  const dbPath = path.join(dir, STATE_DB_FILENAME);
  let walBytes = 0;
  try {
    walBytes = fs.statSync(`${dbPath}-wal`).size;
  } catch {
    walBytes = 0;
  }
  const cached = DB_CACHE.get(cacheKey(dir, false));
  if (!fs.existsSync(dbPath)) {
    return {
      status: "unopened",
      wal_bytes: walBytes,
      last_recovery: null,
      last_checkpoint_at: cached?.lastCheckpointAt ?? null,
    };
  }
  let recovery: StateDbRecoveryRecord | null = null;
  let corrupt = false;
  try {
    const raw = getKv(stateDir, STATE_DB_RECOVERY_KEY, { readOnly: !cached });
    if (
      isDict(raw) &&
      typeof raw.quarantined_at === "string" &&
      typeof raw.backup_name === "string"
    ) {
      recovery = {
        quarantined_at: raw.quarantined_at,
        reason: typeof raw.reason === "string" ? raw.reason : "corrupt database",
        backup_name: raw.backup_name,
      };
    }
  } catch (error) {
    corrupt = isSqliteCorrupt(error);
    reportStateDbDiagnostic("state_db.health", error);
  }
  return {
    status: corrupt ? "corrupt" : recovery ? "recovered" : "ok",
    wal_bytes: walBytes,
    last_recovery: recovery,
    last_checkpoint_at: cached?.lastCheckpointAt ?? null,
  };
}

export const openStateDb = (stateDir: string, options?: { create?: boolean; readOnly?: boolean }): DatabaseSync | null =>
  getCachedEntry(stateDir, options)?.db ?? null;

export function withStateDbTransaction<T>(stateDir: string, fn: (db: DatabaseSync) => T): T {
  const entry = getCachedEntry(stateDir, { create: true })!;
  const before = Number((entry.db.prepare("SELECT total_changes() AS n").get() as { n: number } | undefined)?.n ?? 0);
  const result = runInTx(entry.db, () => fn(entry.db));
  const after = Number((entry.db.prepare("SELECT total_changes() AS n").get() as { n: number } | undefined)?.n ?? 0);
  if (after > before) entry.localWriteSeq += 1;
  return result;
}

export function stateDbRevision(stateDir: string): string {
  const entry = getCachedEntry(stateDir, { create: false });
  if (!entry) return "";
  try {
    const row = entry.db.prepare("PRAGMA data_version").get() as { data_version?: number } | undefined;
    return `${row?.data_version ?? 0}:${entry.localWriteSeq}`;
  } catch { return ""; }
}

// -- Jobs table helpers -----------------------------------------------------

export function getJobMeta(stateDir: string, jobId: string, options?: { readOnly?: boolean }): Dict | null {
  const row = openStateDb(stateDir, options)?.prepare("SELECT meta_json FROM jobs WHERE job_id = ?").get(jobId) as { meta_json: string } | undefined;
  const parsed = row ? parseJson(row.meta_json) : null;
  return isDict(parsed) ? parsed : null;
}

export const getJobStatus = (stateDir: string, jobId: string): string | null =>
  (openStateDb(stateDir)?.prepare("SELECT status FROM jobs WHERE job_id = ?").get(jobId) as { status: string } | undefined)?.status ?? null;

export function upsertJobMeta(stateDir: string, jobId: string, meta: Dict, updatedAt = Date.now() / 1000): void {
  const entry = getCachedEntry(stateDir, { create: true })!;
  withBusyRetry(() => entry.db.prepare("INSERT OR REPLACE INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)")
    .run(jobId, normalizeStatus(meta), updatedAt, JSON.stringify(meta)));
  entry.localWriteSeq += 1;
}

export function updateJobMetaAtomic<T>(stateDir: string, jobId: string, mutate: (meta: Dict) => { patch?: Dict; next?: Dict; result: T }): T | null {
  const entry = getCachedEntry(stateDir, { create: false });
  if (!entry) return null;
  const tx = runInTx(entry.db, () => {
    const row = entry.db.prepare("SELECT meta_json FROM jobs WHERE job_id = ?").get(jobId) as { meta_json: string } | undefined;
    const meta = row ? parseJson(row.meta_json) : null;
    if (!isDict(meta)) return { mutated: false, output: null as T | null };
    const { patch, next, result } = mutate(meta);
    const updated = next ?? (patch ? { ...meta, ...patch } : null);
    if (updated) {
      entry.db.prepare("UPDATE jobs SET status = ?, updated_at = ?, meta_json = ? WHERE job_id = ?")
        .run(normalizeStatus(updated), Date.now() / 1000, JSON.stringify(updated), jobId);
      return { mutated: true, output: result };
    }
    return { mutated: false, output: result };
  });
  if (tx.mutated) entry.localWriteSeq += 1;
  return tx.output;
}

export function deleteJobMetas(stateDir: string, jobIds: readonly string[]): number {
  const entry = jobIds.length > 0 ? getCachedEntry(stateDir, { create: false }) : null;
  if (!entry) return 0;
  const removed = runInTx(entry.db, () => {
    const stmt = entry.db.prepare("DELETE FROM jobs WHERE job_id = ?");
    return jobIds.reduce((sum, id) => sum + Number(stmt.run(id).changes ?? 0), 0);
  });
  if (removed > 0) entry.localWriteSeq += 1;
  return removed;
}

export function listJobRows(stateDir: string, options?: { readOnly?: boolean }): JobMetaRow[] {
  const rows = (openStateDb(stateDir, options)?.prepare("SELECT job_id, status, updated_at, meta_json FROM jobs ORDER BY job_id ASC").all() ?? []) as
    Array<{ job_id: string; status: string; updated_at: number; meta_json: string }>;
  return rows.flatMap((row) => {
    const parsed = parseJson(row.meta_json);
    return isDict(parsed) ? [{ job_id: row.job_id, status: row.status, updated_at: row.updated_at, meta: parsed }] : [];
  });
}

export const listJobIds = (stateDir: string, options?: { readOnly?: boolean }): string[] =>
  ((openStateDb(stateDir, options)?.prepare("SELECT job_id FROM jobs ORDER BY job_id ASC").all() ?? []) as Array<{ job_id: string }>).map((r) => r.job_id);

export const countJobs = (stateDir: string, options?: { readOnly?: boolean }): number =>
  Number((openStateDb(stateDir, options)?.prepare("SELECT COUNT(*) AS n FROM jobs").get() as { n: number } | undefined)?.n ?? 0);

function queryByStatuses<T>(stateDir: string, statuses: Iterable<string>, sql: string, options?: { readOnly?: boolean }): T[] {
  const list = [...statuses];
  const db = list.length > 0 ? openStateDb(stateDir, options) : null;
  return db ? (db.prepare(sql.replace("__IN__", list.map(() => "?").join(","))).all(...list) as T[]) : [];
}

export const listActiveJobIds = (stateDir: string, statuses: Iterable<string>, options?: { readOnly?: boolean }): string[] =>
  queryByStatuses<{ job_id: string }>(stateDir, statuses, "SELECT job_id FROM jobs WHERE status IN (__IN__)", options).map((r) => r.job_id);

export const listActiveJobMetas = (stateDir: string, statuses: Iterable<string>, options?: { readOnly?: boolean }): Dict[] =>
  queryByStatuses<{ meta_json: string }>(stateDir, statuses, "SELECT meta_json FROM jobs WHERE status IN (__IN__)", options)
    .map((r) => parseJson(r.meta_json)).filter(isDict);

export const hasActiveJobs = (stateDir: string, statuses: Iterable<string>): boolean =>
  queryByStatuses(stateDir, statuses, "SELECT 1 FROM jobs WHERE status IN (__IN__) LIMIT 1").length > 0;

// -- Brain states, conversation states & KV store helpers -------------------

export const listBrainStateRows = (stateDir: string): BrainStateRow[] =>
  (openStateDb(stateDir)?.prepare("SELECT conversation_id, status, updated_at, payload_json FROM brain_states").all() ?? []) as unknown as BrainStateRow[];

export function getBrainStateRow(stateDir: string, conversationId?: string | null): BrainStateRow | null {
  const db = openStateDb(stateDir);
  if (!db) return null;
  const row = conversationId
    ? db.prepare("SELECT conversation_id, status, updated_at, payload_json FROM brain_states WHERE conversation_id = ?").get(conversationId)
    : db.prepare("SELECT conversation_id, status, updated_at, payload_json FROM brain_states ORDER BY updated_at DESC LIMIT 1").get();
  return (row as BrainStateRow | undefined) ?? null;
}

export function upsertBrainStateRow(stateDir: string, conversationId: string, status: string, updatedAt: number, payload: Dict): void {
  const entry = getCachedEntry(stateDir, { create: true })!;
  withBusyRetry(() => entry.db.prepare("INSERT OR REPLACE INTO brain_states (conversation_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?)")
    .run(conversationId, status, updatedAt, JSON.stringify(payload)));
  entry.localWriteSeq += 1;
}

export function deleteBrainStateRow(stateDir: string, conversationId: string): void {
  const entry = getCachedEntry(stateDir, { create: false });
  if (entry && withBusyRetry(() => Number(entry.db.prepare("DELETE FROM brain_states WHERE conversation_id = ?").run(conversationId).changes ?? 0)) > 0) {
    entry.localWriteSeq += 1;
  }
}

export function getConversationStateRow(stateDir: string, conversationId: string): Dict | null {
  const row = openStateDb(stateDir)?.prepare("SELECT payload_json FROM conversation_states WHERE conversation_id = ?").get(conversationId) as { payload_json: string } | undefined;
  const parsed = row ? parseJson(row.payload_json) : null;
  return isDict(parsed) ? parsed : null;
}

export const listConversationStateIds = (stateDir: string): string[] =>
  ((openStateDb(stateDir)?.prepare("SELECT conversation_id FROM conversation_states").all() ?? []) as Array<{ conversation_id: string }>).map((r) => r.conversation_id);

export function updateConversationStateRow(
  stateDir: string,
  conversationId: string,
  update: (current: Dict) => Dict | null,
): boolean {
  const entry = getCachedEntry(stateDir, { create: true })!;
  const written = runInTx(entry.db, () => {
    const row = entry.db.prepare("SELECT payload_json FROM conversation_states WHERE conversation_id = ?").get(conversationId) as { payload_json: string } | undefined;
    const parsed = row ? parseJson(row.payload_json) : null;
    const current = isDict(parsed) ? parsed : {};
    const patch = update(current);
    if (patch === null) return false;
    entry.db.prepare("INSERT OR REPLACE INTO conversation_states (conversation_id, payload_json, updated_at) VALUES (?, ?, ?)")
      .run(conversationId, JSON.stringify({ ...current, ...patch }), Date.now() / 1000);
    return true;
  });
  if (written) entry.localWriteSeq += 1;
  return written;
}

export function getKv(stateDir: string, key: string, options?: { readOnly?: boolean }): unknown {
  const row = openStateDb(stateDir, options)?.prepare("SELECT value_json FROM kv_store WHERE key = ?").get(key) as { value_json: string } | undefined;
  return row ? parseJson(row.value_json) : null;
}

export function setKv(stateDir: string, key: string, value: unknown): void {
  const entry = getCachedEntry(stateDir, { create: true })!;
  withBusyRetry(() => entry.db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)")
    .run(key, JSON.stringify(value), Date.now() / 1000));
  entry.localWriteSeq += 1;
}

export function mutateKv<T>(
  stateDir: string,
  key: string,
  fn: (current: unknown) => { value: unknown; changed: boolean; result: T },
  options?: { createIfMissing?: boolean },
): T {
  const entry = getCachedEntry(stateDir, { create: options?.createIfMissing !== false });
  if (!entry) return fn(null).result;
  const tx = runInTx(entry.db, () => {
    const row = entry.db.prepare("SELECT value_json FROM kv_store WHERE key = ?").get(key) as { value_json: string } | undefined;
    const { value, changed, result } = fn(row ? parseJson(row.value_json) : null);
    if (changed) {
      entry.db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)")
        .run(key, JSON.stringify(value), Date.now() / 1000);
    }
    return { mutated: changed, output: result };
  });
  if (tx.mutated) entry.localWriteSeq += 1;
  return tx.output;
}
