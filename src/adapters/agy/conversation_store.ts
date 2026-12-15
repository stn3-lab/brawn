// Read-only conversation activity probes.
//
// The notifier must prove that a wake-up actually landed before marking a job
// notified. AGY stores the authoritative step history in
// `conversations/<conversationId>.db` (SQLite); the JSONL transcript is a
// secondary, human-readable mirror. Both are opened strictly read-only — this
// module must never write to AGY's databases.
//
// `node:sqlite` is only available on newer Node runtimes. It is loaded lazily
// through `createRequire` so the plugin still starts (with transcript-only
// fallbacks) on older hosts and in restricted sandboxes.

import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

import { resolveAntigravityDataDir } from "./platform_discovery";

export type ConversationDbState = "absent" | "unreadable" | "available";

export interface ConversationDbHead {
  path: string;
  state: ConversationDbState;
  /** `node:sqlite`, the read-only CLI fallback, or null. */
  reader: "node:sqlite" | "sqlite3" | null;
  available: boolean;
  stepCount: number;
  maxStepIndex: number;
  /** Newest mtime of the DB and its WAL file, epoch seconds. */
  activityAt: number;
  error: string | null;
}

export interface ConversationTranscriptHead {
  path: string;
  available: boolean;
  size: number;
  mtime: number;
}

export interface ConversationStepHead {
  conversationId: string;
  db: ConversationDbHead;
  transcript: ConversationTranscriptHead;
  /** DB is the authoritative baseline; transcript alone is informational. */
  authoritative: boolean;
}

export interface ConversationHeadOptions {
  /** Antigravity data root (`~/.gemini/antigravity`). */
  agyDataDir?: string | null;
  antigravityDir?: string | null;
  /** Explicit DB/transcript overrides (unit tests). */
  dbPath?: string | null;
  transcriptPath?: string | null;
  /** Skip the DB probe entirely (synthetic tests / restricted hosts). */
  readDb?: boolean;
  /** Exercise the read-only `sqlite3` fallback (unit tests). */
  forceSqlite3?: boolean;
  /** Test/diagnostic override that ignores `node:sqlite`. */
  disableNodeSqlite?: boolean;
}

export interface WakeMarkerOptions extends ConversationHeadOptions {
  /** How many trailing step rows to scan in the DB. */
  dbTailRows?: number;
  /** How many trailing transcript bytes to scan. */
  transcriptTailBytes?: number;
}

const require = createRequire(import.meta.url);

type SqliteModule = typeof import("node:sqlite");
let sqliteModule: SqliteModule | null | undefined;

function loadSqlite(): SqliteModule | null {
  if (sqliteModule !== undefined) return sqliteModule;
  try {
    sqliteModule = require("node:sqlite") as SqliteModule;
  } catch {
    sqliteModule = null;
  }
  return sqliteModule;
}

function defaultAgyDataDir(): string {
  return resolveAntigravityDataDir();
}

/** True when this runtime exposes the built-in `node:sqlite` module. */
export function isNodeSqliteAvailable(): boolean {
  return loadSqlite() !== null;
}

export type ConversationStoreMode = "node:sqlite" | "sqlite3" | "disabled";

export interface ConversationStoreCapabilities {
  nodeSqlite: boolean;
  sqliteCli: boolean;
  mode: ConversationStoreMode;
}

let sqliteCliAvailable: boolean | undefined;

function hasSqliteCli(): boolean {
  if (sqliteCliAvailable !== undefined) return sqliteCliAvailable;
  try {
    const result = spawnSync("sqlite3", ["-version"], {
      encoding: "utf8",
      timeout: 1_000,
      maxBuffer: 16 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
      windowsHide: true,
    });
    sqliteCliAvailable = !result.error && result.status === 0;
  } catch {
    sqliteCliAvailable = false;
  }
  return sqliteCliAvailable;
}

/** Diagnostic surface for hosts that lack `node:sqlite`. */
export function conversationStoreCapabilities(): ConversationStoreCapabilities {
  const nodeSqlite = isNodeSqliteAvailable();
  const sqliteCli = hasSqliteCli();
  return {
    nodeSqlite,
    sqliteCli,
    mode: nodeSqlite ? "node:sqlite" : sqliteCli ? "sqlite3" : "disabled",
  };
}

function resolveDataDir(options: ConversationHeadOptions): string {
  const explicit =
    typeof options.agyDataDir === "string" && options.agyDataDir.trim()
      ? options.agyDataDir.trim()
      : typeof options.antigravityDir === "string" && options.antigravityDir.trim()
        ? options.antigravityDir.trim()
        : "";
  return explicit || defaultAgyDataDir();
}

/** `<agyDataDir>/conversations/<conversationId>.db`. */
export function conversationDbPath(
  conversationId: string,
  agyDataDir = defaultAgyDataDir(),
): string {
  return path.join(agyDataDir, "conversations", `${conversationId}.db`);
}

/** `<agyDataDir>/brain/<conversationId>/.system_generated/logs/transcript.jsonl`. */
export function conversationTranscriptPath(
  conversationId: string,
  agyDataDir = defaultAgyDataDir(),
): string {
  return path.join(
    agyDataDir,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
}

function mtimeSec(target: string): number {
  try {
    return fs.statSync(target).mtimeMs / 1000;
  } catch {
    return 0;
  }
}

/** Read the step head without ever mutating the database. */
function readDbHeadViaCli(dbPath: string): ConversationDbHead | null {
  try {
    const result = spawnSync(
      "sqlite3",
      [
        "-readonly",
        "-batch",
        dbPath,
        "SELECT COUNT(*) || '|' || IFNULL(MAX(idx), -1) FROM steps;",
      ],
      {
        encoding: "utf8",
        timeout: 2_000,
        maxBuffer: 64 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
        windowsHide: true,
      },
    );
    if (result.error || result.status !== 0) return null;
    const match = String(result.stdout ?? "").trim().match(/^(\d+)\|(-?\d+)$/);
    if (!match) return null;
    return {
      path: dbPath,
      state: "available",
      reader: "sqlite3",
      available: true,
      stepCount: Number(match[1]),
      maxStepIndex: Number(match[2]),
      activityAt: Math.max(mtimeSec(dbPath), mtimeSec(`${dbPath}-wal`)),
      error: null,
    };
  } catch {
    return null;
  }
}

/** Read the step head without ever mutating the database. */
export function readConversationDbHead(
  dbPath: string,
  forceSqlite3 = false,
  disableNodeSqlite = false,
): ConversationDbHead {
  const absent: ConversationDbHead = {
    path: dbPath,
    state: "absent",
    reader: null,
    available: false,
    stepCount: 0,
    maxStepIndex: -1,
    activityAt: 0,
    error: null,
  };
  try {
    if (!fs.existsSync(dbPath)) {
      return { ...absent, error: "missing" };
    }
  } catch {
    return { ...absent, state: "unreadable", error: "inaccessible" };
  }
  const activityAt = Math.max(mtimeSec(dbPath), mtimeSec(`${dbPath}-wal`));
  if (forceSqlite3) {
    const cli = readDbHeadViaCli(dbPath);
    if (cli) return cli;
    return {
      ...absent,
      state: "unreadable",
      available: false,
      activityAt,
      error: "sqlite3 fallback unavailable",
    };
  }
  const sqlite = disableNodeSqlite ? null : loadSqlite();
  if (!sqlite) {
    const cli = readDbHeadViaCli(dbPath);
    if (cli) return cli;
    return {
      ...absent,
      state: "unreadable",
      available: false,
      activityAt,
      error: "node:sqlite and sqlite3 fallback unavailable",
    };
  }
  let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const row = db
      .prepare("SELECT COUNT(*) AS c, MAX(idx) AS m FROM steps")
      .get() as { c?: number; m?: number | null } | undefined;
    const stepCount = Number(row?.c) || 0;
    const maxStepIndex =
      row?.m === null || row?.m === undefined ? -1 : Number(row.m);
    return {
      path: dbPath,
      state: "available",
      reader: "node:sqlite",
      available: true,
      stepCount,
      maxStepIndex: Number.isFinite(maxStepIndex) ? maxStepIndex : -1,
      activityAt,
      error: null,
    };
  } catch (error) {
    const cli = readDbHeadViaCli(dbPath);
    if (cli) return cli;
    return {
      ...absent,
      state: "unreadable",
      available: false,
      activityAt,
      error: error instanceof Error ? error.message : String(error),
    };
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort close
    }
  }
}

function readTranscriptHead(
  conversationId: string,
  options: ConversationHeadOptions,
): ConversationTranscriptHead {
  const target =
    (typeof options.transcriptPath === "string" && options.transcriptPath.trim()) ||
    conversationTranscriptPath(conversationId, resolveDataDir(options));
  try {
    const stat = fs.statSync(target);
    return {
      path: target,
      available: true,
      size: stat.size,
      mtime: stat.mtimeMs / 1000,
    };
  } catch {
    return { path: target, available: false, size: 0, mtime: 0 };
  }
}

/** Read both heads for one conversation. Never throws. */
export function readConversationStepHead(
  conversationId: string,
  options: ConversationHeadOptions = {},
): ConversationStepHead {
  const dbPath =
    (typeof options.dbPath === "string" && options.dbPath.trim()) ||
    conversationDbPath(conversationId, resolveDataDir(options));
  const db =
    options.readDb === false
      ? {
          path: dbPath,
          state: "absent" as const,
          reader: null,
          available: false,
          stepCount: 0,
          maxStepIndex: -1,
          activityAt: 0,
          error: "disabled",
        }
      : readConversationDbHead(
          dbPath,
          options.forceSqlite3 === true,
          options.disableNodeSqlite === true,
        );
  const transcript = readTranscriptHead(conversationId, options);
  return {
    conversationId,
    db,
    transcript,
    authoritative: db.available,
  };
}

function readTail(target: string, maxBytes: number): string {
  try {
    const stat = fs.statSync(target);
    const start = Math.max(0, stat.size - Math.max(1024, maxBytes));
    const fd = fs.openSync(target, "r");
    try {
      const buffer = Buffer.alloc(stat.size - start);
      fs.readSync(fd, buffer, 0, buffer.length, start);
      return buffer.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return "";
  }
}

/**
 * True when the correlation token appears in the DB step tail or the
 * transcript tail. The token is short and unique per delivery, so substring
 * matching is unambiguous.
 */
export function findWakeMarker(
  conversationId: string,
  token: string,
  options: WakeMarkerOptions = {},
): boolean {
  const marker = typeof token === "string" ? token.trim() : "";
  if (!marker) return false;
  const dataDir = resolveDataDir(options);
  const dbPath =
    (typeof options.dbPath === "string" && options.dbPath.trim()) ||
    conversationDbPath(conversationId, dataDir);
  const sqlite = loadSqlite();
  if (sqlite && options.readDb !== false) {
    let db: InstanceType<SqliteModule["DatabaseSync"]> | null = null;
    try {
      if (fs.existsSync(dbPath)) {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        const limit = Math.max(1, Math.min(32, options.dbTailRows ?? 8));
        let rows: Array<{ payload?: string | null; metadata?: string | null }>;
        try {
          rows = db
            .prepare(
              `SELECT CAST(step_payload AS TEXT) AS payload,
                      CAST(metadata AS TEXT) AS metadata
                 FROM steps ORDER BY idx DESC LIMIT ?`,
            )
            .all(limit) as typeof rows;
        } catch {
          // Older/synthetic schemas may not have a metadata column.
          rows = db
            .prepare(
              `SELECT CAST(step_payload AS TEXT) AS payload
                 FROM steps ORDER BY idx DESC LIMIT ?`,
            )
            .all(limit) as typeof rows;
        }
        if (
          rows.some(
            (row) =>
              String(row.payload ?? "").includes(marker) ||
              String(row.metadata ?? "").includes(marker),
          )
        ) {
          return true;
        }
      }
    } catch {
      // fall through to the transcript
    } finally {
      try {
        db?.close();
      } catch {
        // best-effort close
      }
    }
  }
  const transcript =
    (typeof options.transcriptPath === "string" && options.transcriptPath.trim()) ||
    conversationTranscriptPath(conversationId, dataDir);
  return readTail(transcript, options.transcriptTailBytes ?? 96 * 1024).includes(
    marker,
  );
}

/** True when the DB or transcript moved past the captured baseline. */
export function conversationHeadAdvanced(
  baseline: ConversationStepHead,
  current: ConversationStepHead,
): boolean {
  if (baseline.db.available && current.db.available) {
    return (
      current.db.stepCount > baseline.db.stepCount ||
      current.db.maxStepIndex > baseline.db.maxStepIndex
    );
  }
  if (baseline.transcript.available && current.transcript.available) {
    return (
      current.transcript.size > baseline.transcript.size ||
      current.transcript.mtime > baseline.transcript.mtime + 0.001
    );
  }
  return false;
}
