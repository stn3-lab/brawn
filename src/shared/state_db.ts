// Unified zero-native `node:sqlite` WAL store (`<stateDir>/brawn.db`).
//
// Consolidates jobs metadata, brain hook states, pending completions, and
// key-value state (retention rollups, migration markers) into one ACID store
// with one-time transactional auto-migration from legacy JSON files.

import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";

import {
  PRIVATE_DIR_MODE,
  applyPrivateDirMode,
  applyPrivateFileMode,
  isDict,
  safeRealpath,
} from "./utils";

type Dict = Record<string, any>;
export interface JobMetaRow { job_id: string; status: string; updated_at: number; meta: Dict }
export interface BrainStateRow { conversation_id: string; status: string; updated_at: number; payload_json: string }
interface MigrationState { version: 1; migrated_at: number; failed?: Record<string, string> }
interface CachedDb { db: DatabaseSync; dbPath: string; localWriteSeq: number; failedLegacy: Record<string, string> | null }

export const STATE_DB_FILENAME = "brawn.db";
const MIGRATION_KEY = "migrated_json_v1";
const LEGACY_TOP_FILES = ["brain_state.json", "pending_completions.json", "retention_rollups.json"] as const;
const DB_CACHE = new Map<string, CachedDb>();
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));
let exitHookRegistered = false;

const SCHEMA_SQL =
  "CREATE TABLE IF NOT EXISTS jobs (job_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, meta_json TEXT NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);" +
  "CREATE TABLE IF NOT EXISTS brain_states (conversation_id TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at REAL NOT NULL, payload_json TEXT NOT NULL);" +
  "CREATE TABLE IF NOT EXISTS pending_completions (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, sort_order INTEGER NOT NULL, payload_json TEXT NOT NULL);" +
  "CREATE INDEX IF NOT EXISTS idx_pending_conv ON pending_completions(conversation_id);" +
  "CREATE TABLE IF NOT EXISTS kv_store (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at REAL NOT NULL);";

const canonicalDir = (stateDir: string): string => safeRealpath(path.resolve(stateDir));
const cacheKey = (dir: string, readOnly: boolean): string => `${readOnly ? "ro:" : "rw:"}${dir}`;
const normalizeStatus = (meta: Dict): string => String(meta.status ?? "unknown").trim().toLowerCase() || "unknown";
const isSafeChild = (name: string): boolean => Boolean(name) && !/[\0/\\]/.test(name) && name !== "." && name !== "..";
const normalizeTs = (v: unknown, fb: number): number => {
  const n = typeof v === "number" ? v : Number(v);
  return !Number.isFinite(n) ? fb : n > 100_000_000_000 ? n / 1000 : n;
};
const parseJson = (text: string): unknown => { try { return JSON.parse(text); } catch { return null; } };
const fileSig = (p: string): string | null => {
  try { const s = fs.statSync(p, { bigint: true }); return s.isFile() ? `${s.size}:${s.mtimeNs}` : null; } catch { return null; }
};

function isSqliteBusy(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const err = error as { errcode?: unknown; message?: unknown };
  const code = Number(err.errcode);
  return code === 5 || code === 6 || /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database is busy/i.test(String(err.message ?? ""));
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

/** Close any cached SQLite handle for `stateDir` (prevents Windows EBUSY on temp cleanup). */
export function closeStateDb(stateDir: string): void {
  const dir = canonicalDir(stateDir);
  closeByKey(cacheKey(dir, false));
  closeByKey(cacheKey(dir, true));
}

/** Close every cached SQLite handle in this process. */
export function closeAllStateDbs(): void {
  for (const key of [...DB_CACHE.keys()]) closeByKey(key);
}

function collectLegacyRelPaths(stateDir: string): string[] {
  const paths: string[] = [];
  const jobsDir = path.join(stateDir, "jobs");
  try {
    for (const e of fs.readdirSync(jobsDir, { withFileTypes: true })) {
      if (e.isDirectory() && isSafeChild(e.name) && fileSig(path.join(jobsDir, e.name, "meta.json")) !== null) {
        paths.push(`jobs/${e.name}/meta.json`);
      }
    }
  } catch { /* jobs/ absent */ }
  for (const name of LEGACY_TOP_FILES) {
    if (fileSig(path.join(stateDir, name)) !== null) paths.push(name);
  }
  return paths;
}

function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  withBusyRetry(() => db.exec("BEGIN IMMEDIATE"));
  try { const out = fn(); db.exec("COMMIT"); return out; } catch (error) { try { db.exec("ROLLBACK"); } catch { /* ignore */ } throw error; }
}

function readMigrationState(db: DatabaseSync): MigrationState | null {
  const row = db.prepare("SELECT value_json FROM kv_store WHERE key = ?").get(MIGRATION_KEY) as { value_json: string } | undefined;
  const parsed = row ? parseJson(row.value_json) : null;
  if (!isDict(parsed)) return null;
  const failed = isDict(parsed.failed)
    ? Object.fromEntries(Object.entries(parsed.failed).filter(([, v]) => typeof v === "string"))
    : undefined;
  return { version: 1, migrated_at: Number(parsed.migrated_at) || 0, ...(failed && Object.keys(failed).length > 0 ? { failed } : {}) };
}

function importLegacyTarget(db: DatabaseSync, stateDir: string, relPath: string, nowSec: number): boolean {
  let raw: unknown;
  try { raw = JSON.parse(fs.readFileSync(path.join(stateDir, relPath), "utf8")); } catch { return false; }
  if (relPath.startsWith("jobs/")) {
    const jobId = relPath.split("/")[1] ?? "";
    if (!isDict(raw) || Object.keys(raw).length === 0 || !isSafeChild(jobId)) return false;
    db.prepare("INSERT OR IGNORE INTO jobs (job_id, status, updated_at, meta_json) VALUES (?, ?, ?, ?)")
      .run(jobId, normalizeStatus(raw), normalizeTs(raw.finished_at ?? raw.created_at, nowSec), JSON.stringify(raw));
    return true;
  }
  if (relPath === "brain_state.json") {
    if (!isDict(raw)) return false;
    const ins = db.prepare("INSERT OR IGNORE INTO brain_states (conversation_id, status, updated_at, payload_json) VALUES (?, ?, ?, ?)");
    const list: Array<[string, Dict]> = isDict(raw.conversations)
      ? (Object.entries(raw.conversations).filter(([, v]) => isDict(v)) as Array<[string, Dict]>)
      : typeof raw.conversation_id === "string" && raw.conversation_id.trim() ? [[raw.conversation_id.trim(), raw]] : [];
    for (const [k, v] of list) {
      const id = String(v.conversation_id ?? v.conversationId ?? k).trim();
      const status = String(v.status ?? "").trim().toLowerCase();
      if (!id || (status !== "running" && status !== "idle")) continue;
      const updatedAt = normalizeTs(v.updated_at ?? v.updatedAt ?? v.at, 0);
      ins.run(id, status, updatedAt, JSON.stringify({ conversation_id: id, status, updated_at: updatedAt }));
    }
    return true;
  }
  if (relPath === "pending_completions.json") {
    const items = isDict(raw) && Array.isArray(raw.items) ? raw.items : Array.isArray(raw) ? raw : null;
    if (!items) return false;
    const ins = db.prepare("INSERT OR IGNORE INTO pending_completions (id, conversation_id, sort_order, payload_json) VALUES (?, ?, ?, ?)");
    items.forEach((item, idx) => {
      if (!isDict(item)) return;
      const id = (typeof item.id === "string" && item.id) || (typeof item.job_id === "string" ? item.job_id : "");
      const convId = typeof item.conversation_id === "string" ? item.conversation_id : "";
      if (id && convId) ins.run(id, convId, idx, JSON.stringify(item));
    });
    return true;
  }
  if (relPath === "retention_rollups.json") {
    if (!isDict(raw)) return false;
    db.prepare("INSERT OR IGNORE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)").run("retention_rollups", JSON.stringify(raw), nowSec);
    return true;
  }
  return true;
}

function saveMigrationState(db: DatabaseSync, migratedAt: number, failed: Record<string, string>, nowSec: number): Record<string, string> | null {
  const hasFailed = Object.keys(failed).length > 0;
  const state: MigrationState = hasFailed ? { version: 1, migrated_at: migratedAt, failed } : { version: 1, migrated_at: migratedAt };
  db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)").run(MIGRATION_KEY, JSON.stringify(state), nowSec);
  return hasFailed ? failed : null;
}

function retryFailedLegacyFiles(db: DatabaseSync, stateDir: string, failed: Record<string, string>): Record<string, string> | null {
  if (!Object.entries(failed).some(([rel, sig]) => fileSig(path.join(stateDir, rel)) !== sig)) return failed;
  return runInTx(db, () => {
    const state = readMigrationState(db);
    if (!state?.failed) return null;
    const nowSec = Date.now() / 1000;
    const nextFailed: Record<string, string> = {};
    for (const [rel, prevSig] of Object.entries(state.failed)) {
      const sig = fileSig(path.join(stateDir, rel));
      if (sig === null) continue;
      if (sig === prevSig) { nextFailed[rel] = prevSig; continue; }
      if (!importLegacyTarget(db, stateDir, rel, nowSec)) nextFailed[rel] = sig;
    }
    return saveMigrationState(db, state.migrated_at || nowSec, nextFailed, nowSec);
  });
}

function migrateLegacyJsonOnce(db: DatabaseSync, stateDir: string): Record<string, string> | null {
  const existing = readMigrationState(db);
  if (existing) return existing.failed ? retryFailedLegacyFiles(db, stateDir, existing.failed) : null;
  return runInTx(db, () => {
    const inside = readMigrationState(db);
    if (inside) return inside.failed ?? null;
    const nowSec = Date.now() / 1000;
    const failed: Record<string, string> = {};
    for (const rel of collectLegacyRelPaths(stateDir)) {
      const sig = fileSig(path.join(stateDir, rel));
      if (sig !== null && !importLegacyTarget(db, stateDir, rel, nowSec)) failed[rel] = sig;
    }
    return saveMigrationState(db, nowSec, failed, nowSec);
  });
}

function getCachedEntry(stateDir: string, options: { create?: boolean; readOnly?: boolean } = {}): CachedDb | null {
  const dir = canonicalDir(stateDir);
  const dbPath = path.join(dir, STATE_DB_FILENAME);
  const readOnly = options.readOnly === true;
  const key = cacheKey(dir, readOnly);
  const existing = DB_CACHE.get(key);
  if (existing) {
    if (fs.existsSync(dbPath)) {
      if (!readOnly && existing.failedLegacy) {
        const nextFailed = retryFailedLegacyFiles(existing.db, dir, existing.failedLegacy);
        if (nextFailed !== existing.failedLegacy) { existing.failedLegacy = nextFailed; existing.localWriteSeq += 1; }
      }
      return existing;
    }
    closeByKey(key);
  }
  const dbExists = fs.existsSync(dbPath);
  if (readOnly && !dbExists) return null;
  if (!readOnly && !options.create && !dbExists && (!fs.existsSync(dir) || collectLegacyRelPaths(dir).length === 0)) return null;
  if (!readOnly) { fs.mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR_MODE }); applyPrivateDirMode(dir); }
  if (!exitHookRegistered) { exitHookRegistered = true; process.once("exit", closeAllStateDbs); }
  const db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
  let failedLegacy: Record<string, string> | null = null;
  try {
    if (readOnly) {
      db.exec("PRAGMA busy_timeout = 5000;");
    } else {
      applyPrivateFileMode(dbPath);
      withBusyRetry(() => {
        db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
        db.exec(SCHEMA_SQL);
      });
      failedLegacy = migrateLegacyJsonOnce(db, dir);
    }
  } catch (err) {
    try { db.close(); } catch { /* ignore */ }
    throw err;
  }
  const entry: CachedDb = { db, dbPath, localWriteSeq: 0, failedLegacy };
  DB_CACHE.set(key, entry);
  return entry;
}

export const openStateDb = (stateDir: string, options?: { create?: boolean; readOnly?: boolean }): DatabaseSync | null =>
  getCachedEntry(stateDir, options)?.db ?? null;

export function withStateDbTransaction<T>(stateDir: string, fn: (db: DatabaseSync) => T): T {
  const entry = getCachedEntry(stateDir, { create: true })!;
  const result = runInTx(entry.db, () => fn(entry.db));
  entry.localWriteSeq += 1;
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
  let mutated = false;
  const output = runInTx(entry.db, () => {
    const row = entry.db.prepare("SELECT meta_json FROM jobs WHERE job_id = ?").get(jobId) as { meta_json: string } | undefined;
    const meta = row ? parseJson(row.meta_json) : null;
    if (!isDict(meta)) return null;
    const { patch, next, result } = mutate(meta);
    const updated = next ?? (patch ? { ...meta, ...patch } : null);
    if (updated) {
      entry.db.prepare("UPDATE jobs SET status = ?, updated_at = ?, meta_json = ? WHERE job_id = ?")
        .run(normalizeStatus(updated), Date.now() / 1000, JSON.stringify(updated), jobId);
      mutated = true;
    }
    return result;
  });
  if (mutated) entry.localWriteSeq += 1;
  return output;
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

// -- Brain states & KV store helpers ----------------------------------------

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

export function getKv(stateDir: string, key: string): unknown {
  const row = openStateDb(stateDir)?.prepare("SELECT value_json FROM kv_store WHERE key = ?").get(key) as { value_json: string } | undefined;
  return row ? parseJson(row.value_json) : null;
}

export function mutateKv<T>(stateDir: string, key: string, fn: (current: unknown) => { value: unknown; changed: boolean; result: T }): T {
  return withStateDbTransaction(stateDir, (db) => {
    const row = db.prepare("SELECT value_json FROM kv_store WHERE key = ?").get(key) as { value_json: string } | undefined;
    const { value, changed, result } = fn(row ? parseJson(row.value_json) : null);
    if (changed) {
      db.prepare("INSERT OR REPLACE INTO kv_store (key, value_json, updated_at) VALUES (?, ?, ?)").run(key, JSON.stringify(value), Date.now() / 1000);
    }
    return result;
  });
}
