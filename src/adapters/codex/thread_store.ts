// Read-only Codex thread metadata & active-thread discovery.
//
// Reads `$CODEX_HOME/state_5.sqlite` via `node:sqlite` (`{ readOnly: true }`)
// inside try/catch, and degrades seamlessly to pure-FS scanning of
// `$CODEX_HOME/session_index.jsonl` and `$CODEX_HOME/sessions/**/rollout-*.jsonl`.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";

import { loadNodeSqlite, type NodeSqliteModule } from "../../shared/sqlite_loader";
import { asString, isDict, readHeadBytes, safeRealpath } from "../../shared/utils";
import { resolveCodexHome } from "./platform_discovery";

export interface CodexThreadMeta {
  id: string;
  rolloutPath: string | null;
  title: string;
  model: string;
  modelProvider: string;
  cwd: string;
  source: string;
  originator: string;
  tokensUsed: number;
  updatedAtMs: number;
}

export interface CodexThreadStoreOptions {
  codexHome?: string;
  disableNodeSqlite?: boolean;
}

export interface ResolveActiveThreadOptions extends CodexThreadStoreOptions {
  excludeThreadIds?: Iterable<string> | ReadonlySet<string> | readonly string[] | null;
  maxAgeSec?: number;
  nowMs?: number;
}

interface InternalThreadRecord extends CodexThreadMeta {
  archived: boolean;
}

const MAX_FS_ROLLOUT_SCAN = 80;
const ROLLOUT_HEAD_BYTES = 32 * 1024;
const ROLLOUT_UUID_RE =
  /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.jsonl)?$/i;

/**
 * Normalize a Codex thread title or first user prompt into a crisp single-line
 * label (first non-empty line, collapsed whitespace, clamped to `maxChars` with `…`).
 */
export function sanitizeCodexTitle(raw: string, maxChars = 72): string {
  const text = asString(raw);
  if (!text) return "";
  let firstLine = "";
  for (const line of text.split(/\r\n|\n|\r/)) {
    const collapsed = line.replace(/\s+/g, " ").trim();
    if (collapsed) {
      firstLine = collapsed;
      break;
    }
  }
  if (!firstLine) return "";
  const limit = Math.max(1, Math.trunc(maxChars));
  if (firstLine.length <= limit) return firstLine;
  if (limit === 1) return "…";
  return `${firstLine.slice(0, limit - 1).trimEnd()}…`;
}

function isFile(target: string): boolean {
  try {
    return fs.statSync(target).isFile();
  } catch {
    return false;
  }
}

function isDir(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

function toEpochMs(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return 0;
    return Math.abs(value) < 100_000_000_000 ? Math.trunc(value * 1000) : Math.trunc(value);
  }
  if (typeof value === "bigint") {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.abs(n) < 100_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return 0;
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
      const n = Number(trimmed);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.abs(n) < 100_000_000_000 ? Math.trunc(n * 1000) : Math.trunc(n);
    }
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function toNonNegInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value));
  }
  if (typeof value === "bigint") {
    return Math.max(0, Number(value));
  }
  if (typeof value === "string" && /^\d+$/.test(value.trim())) {
    return Math.max(0, Number.parseInt(value.trim(), 10));
  }
  return 0;
}

function normalizePathKey(target: string): string {
  const raw = asString(target);
  if (!raw) return "";
  let resolved = raw;
  try {
    resolved = safeRealpath(path.resolve(raw));
  } catch {
    resolved = path.resolve(raw);
  }
  const slashed = resolved.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!slashed) return "/";
  return process.platform === "win32" || /^[A-Za-z]:\//.test(slashed)
    ? slashed.toLowerCase()
    : slashed;
}

function findGitRoot(startDir: string): string | null {
  const raw = asString(startDir);
  if (!raw) return null;
  let current: string;
  try {
    current = safeRealpath(path.resolve(raw));
  } catch {
    current = path.resolve(raw);
  }
  if (isFile(current)) {
    current = path.dirname(current);
  }
  for (let depth = 0; depth < 32; depth += 1) {
    const gitMarker = path.join(current, ".git");
    try {
      if (fs.existsSync(gitMarker)) {
        return current;
      }
    } catch {
      return null;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return null;
}

function isExecThread(record: Pick<CodexThreadMeta, "source" | "originator">): boolean {
  const source = record.source.trim().toLowerCase();
  const originator = record.originator.trim().toLowerCase();
  if (source === "exec") return true;
  if (originator === "codex_exec" || originator.includes("codex_exec")) return true;
  return false;
}

function extractThreadIdFromRolloutPath(rolloutPath: string): string {
  const base = path.basename(rolloutPath);
  const match = ROLLOUT_UUID_RE.exec(base);
  if (match) return match[1];
  return path.basename(rolloutPath, path.extname(rolloutPath));
}

function parseRolloutHeadMeta(rolloutPath: string): Partial<CodexThreadMeta> {
  const head = readHeadBytes(rolloutPath, ROLLOUT_HEAD_BYTES);
  if (!head || !head.text) return {};
  const meta: Partial<CodexThreadMeta> = {};
  const lines = head.text.split(/\r\n|\n|\r/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || !line.endsWith("}")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(parsed)) continue;
    const payload = isDict(parsed.payload) ? parsed.payload : {};
    if (parsed.type === "session_meta") {
      if (!meta.id) meta.id = asString(payload.id) || undefined;
      if (!meta.cwd) meta.cwd = asString(payload.cwd) || undefined;
      if (!meta.originator) meta.originator = asString(payload.originator) || undefined;
      if (!meta.source) {
        const src = payload.source;
        if (typeof src === "string") meta.source = src.trim();
        else if (isDict(src)) meta.source = Object.keys(src)[0] ?? "";
      }
      if (!meta.modelProvider) {
        meta.modelProvider = asString(payload.model_provider ?? payload.modelProvider) || undefined;
      }
      if (!meta.model) meta.model = asString(payload.model) || undefined;
      const ts = toEpochMs(payload.timestamp ?? parsed.timestamp);
      if (ts > 0 && !meta.updatedAtMs) meta.updatedAtMs = ts;
    } else if (parsed.type === "turn_context") {
      if (!meta.model) meta.model = asString(payload.model) || undefined;
      if (!meta.cwd) meta.cwd = asString(payload.cwd) || undefined;
    }
    if (meta.id && meta.cwd && meta.originator && meta.model) {
      break;
    }
  }
  return meta;
}

/**
 * Scan `<codexHome>/sessions/` newest-first (bounded to `limit` files) for
 * `rollout-*.jsonl` files, handling both `YYYY/MM/DD/` and flat layouts.
 */
export function scanCodexRolloutFiles(codexHome: string, limit = MAX_FS_ROLLOUT_SCAN): string[] {
  if (!codexHome) return [];
  const sessionsRoot = path.join(codexHome, "sessions");
  if (!isDir(sessionsRoot)) return [];

  const candidates: Array<{ filePath: string; mtimeMs: number }> = [];
  const collectLimit = Math.max(limit * 2, 60);

  const safeSortedDesc = (dir: string): fs.Dirent[] => {
    try {
      return fs
        .readdirSync(dir, { withFileTypes: true })
        .sort((left, right) => (left.name < right.name ? 1 : left.name > right.name ? -1 : 0));
    } catch {
      return [];
    }
  };

  const walk = (dir: string, depth: number): void => {
    if (candidates.length >= collectLimit || depth > 4) return;
    for (const entry of safeSortedDesc(dir)) {
      if (candidates.length >= collectLimit) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (
        entry.isFile() &&
        entry.name.startsWith("rollout-") &&
        entry.name.endsWith(".jsonl")
      ) {
        try {
          const stat = fs.statSync(fullPath);
          candidates.push({ filePath: fullPath, mtimeMs: stat.mtimeMs });
        } catch {
          // ignore disappeared file
        }
      }
    }
  };

  walk(sessionsRoot, 0);
  return candidates
    .sort((left, right) => right.mtimeMs - left.mtimeMs)
    .slice(0, limit)
    .map((entry) => entry.filePath);
}

/** Parse `$CODEX_HOME/session_index.jsonl` into a map keyed by thread id. */
export function readSessionIndexMap(codexHome: string): Map<string, Partial<CodexThreadMeta>> {
  const indexMap = new Map<string, Partial<CodexThreadMeta>>();
  if (!codexHome) return indexMap;
  const indexPath = path.join(codexHome, "session_index.jsonl");
  let content: string;
  try {
    content = fs.readFileSync(indexPath, "utf8");
  } catch {
    return indexMap;
  }
  for (const rawLine of content.split(/\r\n|\n|\r/)) {
    const line = rawLine.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isDict(parsed)) continue;
    const id = asString(parsed.id ?? parsed.thread_id ?? parsed.session_id);
    if (!id) continue;
    const prev = indexMap.get(id) ?? {};
    const title = sanitizeCodexTitle(asString(parsed.thread_name ?? parsed.title)) || prev.title || "";
    const updatedAtMs = Math.max(
      toEpochMs(parsed.updated_at ?? parsed.updatedAt ?? parsed.timestamp),
      prev.updatedAtMs ?? 0,
    );
    indexMap.set(id, {
      id,
      title,
      rolloutPath: asString(parsed.rollout_path ?? parsed.rolloutPath) || prev.rolloutPath || null,
      cwd: asString(parsed.cwd) || prev.cwd || "",
      source: asString(parsed.source) || prev.source || "",
      originator: asString(parsed.originator) || prev.originator || "",
      model: asString(parsed.model) || prev.model || "",
      modelProvider: asString(parsed.model_provider ?? parsed.modelProvider) || prev.modelProvider || "",
      tokensUsed: toNonNegInt(parsed.tokens_used ?? parsed.tokensUsed) || prev.tokensUsed || 0,
      updatedAtMs,
    });
  }
  return indexMap;
}

const ALLOWED_THREAD_COLUMNS = [
  "id",
  "rollout_path",
  "title",
  "model",
  "model_provider",
  "cwd",
  "source",
  "originator",
  "tokens_used",
  "updated_at",
  "archived",
  "first_user_message",
] as const;

function readSqliteThreads(
  codexHome: string,
  options: { disableNodeSqlite?: boolean; threadId?: string; limit?: number } = {},
): InternalThreadRecord[] | null {
  if (options.disableNodeSqlite) return null;
  const dbPath = path.join(codexHome, "state_5.sqlite");
  if (!isFile(dbPath)) return null;
  const sqlite = loadNodeSqlite();
  if (!sqlite) return null;

  let db: InstanceType<NodeSqliteModule["DatabaseSync"]> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const tableInfo = db.prepare("PRAGMA table_info(threads)").all() as Array<{
      name?: string;
    }>;
    if (!Array.isArray(tableInfo) || tableInfo.length === 0) {
      return null;
    }
    const existingCols = new Set(
      tableInfo.map((col) => (typeof col.name === "string" ? col.name : "")).filter(Boolean),
    );
    if (!existingCols.has("id")) return null;

    const selectCols = ALLOWED_THREAD_COLUMNS.filter((col) => existingCols.has(col));
    const orderClause = existingCols.has("updated_at") ? " ORDER BY updated_at DESC" : "";
    let rows: Array<Record<string, unknown>>;
    if (options.threadId) {
      const sql = `SELECT ${selectCols.join(", ")} FROM threads WHERE id = ? LIMIT 1`;
      const row = db.prepare(sql).get(options.threadId) as Record<string, unknown> | undefined;
      rows = row ? [row] : [];
    } else {
      const limit = Math.max(1, Math.min(500, options.limit ?? 200));
      const sql = `SELECT ${selectCols.join(", ")} FROM threads${orderClause} LIMIT ?`;
      rows = db.prepare(sql).all(limit) as Array<Record<string, unknown>>;
    }

    return rows
      .map((row): InternalThreadRecord | null => {
        const id = asString(row.id);
        if (!id) return null;
        const rolloutPath = asString(row.rollout_path) || null;
        const title = sanitizeCodexTitle(asString(row.title) || asString(row.first_user_message));
        const archivedRaw = row.archived;
        const archived =
          archivedRaw === 1 || archivedRaw === true || archivedRaw === "1";
        return {
          id,
          rolloutPath,
          title,
          model: asString(row.model),
          modelProvider: asString(row.model_provider),
          cwd: asString(row.cwd),
          source: asString(row.source),
          originator: asString(row.originator),
          tokensUsed: toNonNegInt(row.tokens_used),
          updatedAtMs: toEpochMs(row.updated_at),
          archived,
        };
      })
      .filter((entry): entry is InternalThreadRecord => entry !== null);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // best-effort close
    }
  }
}

function readFsThreads(codexHome: string, limit = MAX_FS_ROLLOUT_SCAN): InternalThreadRecord[] {
  const indexMap = readSessionIndexMap(codexHome);
  const byId = new Map<string, InternalThreadRecord>();

  const rolloutPaths = scanCodexRolloutFiles(codexHome, limit);
  for (const rolloutPath of rolloutPaths) {
    const headMeta = parseRolloutHeadMeta(rolloutPath);
    const id = headMeta.id || extractThreadIdFromRolloutPath(rolloutPath);
    if (!id) continue;
    let mtimeMs = 0;
    try {
      mtimeMs = Math.trunc(fs.statSync(rolloutPath).mtimeMs);
    } catch {
      // ignore
    }
    const indexed = indexMap.get(id);
    const updatedAtMs = Math.max(
      mtimeMs,
      indexed?.updatedAtMs ?? 0,
      headMeta.updatedAtMs ?? 0,
    );
    byId.set(id, {
      id,
      rolloutPath,
      title: indexed?.title || headMeta.title || "",
      model: headMeta.model || indexed?.model || "",
      modelProvider: headMeta.modelProvider || indexed?.modelProvider || "",
      cwd: headMeta.cwd || indexed?.cwd || "",
      source: headMeta.source || indexed?.source || "",
      originator: headMeta.originator || indexed?.originator || "",
      tokensUsed: indexed?.tokensUsed ?? headMeta.tokensUsed ?? 0,
      updatedAtMs,
      archived: false,
    });
  }

  for (const [id, indexed] of indexMap.entries()) {
    if (byId.has(id)) continue;
    const rolloutPath = indexed.rolloutPath && isFile(indexed.rolloutPath) ? indexed.rolloutPath : null;
    const headMeta = rolloutPath ? parseRolloutHeadMeta(rolloutPath) : {};
    byId.set(id, {
      id,
      rolloutPath,
      title: indexed.title || "",
      model: headMeta.model || indexed.model || "",
      modelProvider: headMeta.modelProvider || indexed.modelProvider || "",
      cwd: headMeta.cwd || indexed.cwd || "",
      source: headMeta.source || indexed.source || "",
      originator: headMeta.originator || indexed.originator || "",
      tokensUsed: indexed.tokensUsed ?? 0,
      updatedAtMs: Math.max(indexed.updatedAtMs ?? 0, headMeta.updatedAtMs ?? 0),
      archived: false,
    });
  }

  return [...byId.values()].sort((left, right) => right.updatedAtMs - left.updatedAtMs);
}

function enrichFromRolloutIfNeeded(record: InternalThreadRecord): InternalThreadRecord {
  if (!record.rolloutPath || !isFile(record.rolloutPath)) return record;
  if (record.originator && record.model && record.cwd) return record;
  const head = parseRolloutHeadMeta(record.rolloutPath);
  return {
    ...record,
    cwd: record.cwd || head.cwd || "",
    source: record.source || head.source || "",
    originator: record.originator || head.originator || "",
    model: record.model || head.model || "",
    modelProvider: record.modelProvider || head.modelProvider || "",
  };
}

function stripInternal(record: InternalThreadRecord): CodexThreadMeta {
  return {
    id: record.id,
    rolloutPath: record.rolloutPath,
    title: record.title,
    model: record.model,
    modelProvider: record.modelProvider,
    cwd: record.cwd,
    source: record.source,
    originator: record.originator,
    tokensUsed: record.tokensUsed,
    updatedAtMs: record.updatedAtMs,
  };
}

/**
 * List up to `limit` rollout file paths from `state_5.sqlite` (newest first),
 * returning an empty list when SQLite is absent or unreadable.
 */
export function listSqliteRolloutPaths(
  codexHome: string,
  limit = 60,
  disableNodeSqlite = false,
): string[] {
  const rows = readSqliteThreads(codexHome, { disableNodeSqlite, limit });
  if (!rows) return [];
  const paths: string[] = [];
  for (const row of rows) {
    if (row.archived) continue;
    if (row.rolloutPath && isFile(row.rolloutPath)) {
      paths.push(row.rolloutPath);
    }
  }
  return paths;
}

/** Find a thread's rollout JSONL path by thread id, or null. */
export function findCodexRolloutPath(
  threadId: string,
  codexHome = resolveCodexHome(),
  disableNodeSqlite = false,
): string | null {
  const id = asString(threadId);
  if (!id || !codexHome) return null;

  const dbRows = readSqliteThreads(codexHome, { disableNodeSqlite, threadId: id });
  if (dbRows && dbRows.length > 0 && dbRows[0].rolloutPath && isFile(dbRows[0].rolloutPath)) {
    return dbRows[0].rolloutPath;
  }

  const indexed = readSessionIndexMap(codexHome).get(id);
  if (indexed?.rolloutPath && isFile(indexed.rolloutPath)) {
    return indexed.rolloutPath;
  }

  const needle = id.toLowerCase();
  for (const rolloutPath of scanCodexRolloutFiles(codexHome, MAX_FS_ROLLOUT_SCAN)) {
    if (path.basename(rolloutPath).toLowerCase().includes(needle)) {
      return rolloutPath;
    }
  }
  return null;
}

/** Read metadata for a single Codex thread by UUID, or null when not found. */
export function readCodexThreadMeta(
  threadId: string,
  opts: CodexThreadStoreOptions = {},
): CodexThreadMeta | null {
  const id = asString(threadId);
  if (!id) return null;
  const codexHome = asString(opts.codexHome) || resolveCodexHome();

  const dbRows = readSqliteThreads(codexHome, {
    disableNodeSqlite: opts.disableNodeSqlite,
    threadId: id,
  });
  if (dbRows && dbRows.length > 0) {
    const enriched = enrichFromRolloutIfNeeded(dbRows[0]);
    if (!enriched.title) {
      const indexed = readSessionIndexMap(codexHome).get(id);
      if (indexed?.title) enriched.title = indexed.title;
    }
    return stripInternal(enriched);
  }

  const fsThreads = readFsThreads(codexHome);
  const found = fsThreads.find((entry) => entry.id === id);
  return found ? stripInternal(found) : null;
}

function cwdMatchRank(
  threadCwd: string,
  targetKey: string,
  targetGitRootKey: string | null,
): number {
  const threadKey = normalizePathKey(threadCwd);
  if (!threadKey || threadKey === "/") return 0;
  if (threadKey === targetKey) return 2;
  if (targetGitRootKey && targetGitRootKey !== "/") {
    if (threadKey === targetGitRootKey) return 1;
    if (threadKey.startsWith(`${targetGitRootKey}/`)) return 1;
  }
  if (targetKey.startsWith(`${threadKey}/`)) return 1;
  if (threadKey.startsWith(`${targetKey}/`)) return 1;
  return 0;
}

/**
 * Resolve the freshest active Codex thread UUID whose normalized `cwd` matches
 * (exact or git-root prefix), preferring non-`exec` Desktop/CLI threads and
 * ALWAYS excluding any id listed in `excludeThreadIds`.
 */
export function resolveActiveThreadForCwd(
  cwd: string,
  opts: ResolveActiveThreadOptions = {},
): string | null {
  const targetKey = normalizePathKey(cwd);
  if (!targetKey) return null;
  const codexHome = asString(opts.codexHome) || resolveCodexHome();
  const gitRoot = findGitRoot(cwd);
  const targetGitRootKey = gitRoot ? normalizePathKey(gitRoot) : null;

  const excluded = new Set<string>();
  if (opts.excludeThreadIds) {
    for (const rawId of opts.excludeThreadIds) {
      const trimmed = asString(rawId);
      if (trimmed) excluded.add(trimmed);
    }
  }

  const nowMs =
    typeof opts.nowMs === "number" && Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
  const maxAgeMs =
    typeof opts.maxAgeSec === "number" && Number.isFinite(opts.maxAgeSec) && opts.maxAgeSec > 0
      ? opts.maxAgeSec * 1000
      : null;

  const dbRows = readSqliteThreads(codexHome, {
    disableNodeSqlite: opts.disableNodeSqlite,
  });
  const records = dbRows !== null ? dbRows : readFsThreads(codexHome);

  interface Candidate {
    record: InternalThreadRecord;
    rank: number;
    nonExec: boolean;
  }

  const matches: Candidate[] = [];
  for (const rawRecord of records) {
    if (rawRecord.archived) continue;
    if (excluded.has(rawRecord.id)) continue;
    if (maxAgeMs !== null && rawRecord.updatedAtMs > 0 && nowMs - rawRecord.updatedAtMs > maxAgeMs) {
      continue;
    }
    const rank = cwdMatchRank(rawRecord.cwd, targetKey, targetGitRootKey);
    if (rank === 0) continue;
    const enriched = enrichFromRolloutIfNeeded(rawRecord);
    matches.push({
      record: enriched,
      rank,
      nonExec: !isExecThread(enriched),
    });
  }

  if (matches.length === 0) return null;

  matches.sort((left, right) => {
    if (left.nonExec !== right.nonExec) return left.nonExec ? -1 : 1;
    if (left.record.updatedAtMs !== right.record.updatedAtMs) {
      return right.record.updatedAtMs - left.record.updatedAtMs;
    }
    return right.rank - left.rank;
  });

  return matches[0].record.id;
}

/** Deterministic fallback session id (`codex-<12-hex-sha256>`) for a workspace cwd. */
export function stableCodexProjectSessionId(cwd: string): string {
  const key = normalizePathKey(cwd) || asString(cwd) || "unknown";
  const digest = crypto.createHash("sha256").update(key).digest("hex").slice(0, 12);
  return `codex-${digest}`;
}
