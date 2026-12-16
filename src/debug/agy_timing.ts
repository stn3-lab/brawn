// Native per-step timing from Antigravity's conversation database.
//
// The text transcript only persists whole seconds, which is far too coarse to
// time a model step: many turns are sub-second, and any step whose rows share
// a second looks instantaneous. AGY does record the real boundaries, but only
// in `<antigravity>/conversations/<id>.db` (`steps.metadata`, a protobuf
// `StepMetadata` blob):
//
//   1  Timestamp  step start
//   6  Timestamp  first model output token available
//   7  Timestamp  step finish
//   9  Usage      input/output/thinking/text token counts + cache reads
//
// `Timestamp` is `{1: seconds, 2: nanos}`. Field 6 is the only first-token
// boundary AGY exposes, so it is what lets the panel separate TTFT from
// decode instead of reporting the whole model span as decoding.
//
// Everything here is defensive and isolated under `src/debug/`: the database
// is an undocumented host implementation detail, may be locked mid-write, or
// may be absent on another AGY build. Any failure degrades to "no native
// timing" rather than throwing.

import * as fs from "node:fs";
import * as path from "node:path";

import { loadNodeSqlite, type NodeSqliteModule } from "../shared/sqlite_loader";

export interface AgyStepUsage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  /** Output split: visible answer tokens. */
  text_tokens: number;
  /** Output split: reasoning tokens. */
  thinking_tokens: number;
}

export interface AgyStepTiming {
  /** Epoch milliseconds when the step started. */
  started_ms: number;
  /** Epoch milliseconds when the first output token was available. */
  first_token_ms: number | null;
  /** Epoch milliseconds when the step finished. */
  finished_ms: number | null;
  usage: AgyStepUsage | null;
}

export interface AgyTimingTable {
  /** Keyed by AGY `step_index`. */
  steps: Map<number, AgyStepTiming>;
  /** File signature the table was read from; null when unavailable. */
  signature: string | null;
}

export function emptyTimingTable(): AgyTimingTable {
  return { steps: new Map(), signature: null };
}

let sqliteWarningShown = false;
const timingCache = new Map<string, AgyTimingTable>();
const TIMING_CACHE_LIMIT = 32;

function loadSqliteWithWarning(): NodeSqliteModule | null {
  const sqlite = loadNodeSqlite();
  if (sqlite === null && !sqliteWarningShown) {
    sqliteWarningShown = true;
    // One line, once per process: native timing is optional telemetry.
    process.emitWarning(
      "node:sqlite unavailable; AGY step timing will fall back to transcript timestamps",
    );
  }
  return sqlite;
}

function readVarint(buffer: Buffer, offset: number): [number, number] | null {
  let value = 0;
  let shift = 0;
  let index = offset;
  while (index < buffer.length) {
    const byte = buffer[index];
    index += 1;
    value += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) {
      return [value, index];
    }
    shift += 7;
    if (shift > 49) {
      return null;
    }
  }
  return null;
}

interface ProtoField {
  number: number;
  wire: number;
  value: number;
  start: number;
  end: number;
}

/** Shallow protobuf field scan: every field this decoder needs is scalar. */
function scanFields(buffer: Buffer): ProtoField[] | null {
  const fields: ProtoField[] = [];
  let offset = 0;
  while (offset < buffer.length) {
    const tag = readVarint(buffer, offset);
    if (tag === null) return null;
    const key = tag[0];
    offset = tag[1];
    const field = Math.floor(key / 8);
    if (field <= 0) return null;
    const wire = key % 8;
    if (wire === 0) {
      const varint = readVarint(buffer, offset);
      if (varint === null) return null;
      fields.push({
        number: field,
        wire,
        value: varint[0],
        start: offset,
        end: varint[1],
      });
      offset = varint[1];
    } else if (wire === 2) {
      const length = readVarint(buffer, offset);
      if (length === null) return null;
      const start = length[1];
      const end = start + length[0];
      if (end > buffer.length) return null;
      fields.push({ number: field, wire, value: length[0], start, end });
      offset = end;
    } else if (wire === 1) {
      offset += 8;
    } else if (wire === 5) {
      offset += 4;
    } else {
      return null;
    }
    if (offset > buffer.length) return null;
  }
  return fields;
}

function timestampMs(buffer: Buffer): number | null {
  const fields = scanFields(buffer);
  if (fields === null) return null;
  let seconds: number | null = null;
  let nanos: number | null = null;
  for (const field of fields) {
    if (field.wire !== 0) continue;
    if (field.number === 1) seconds = field.value;
    if (field.number === 2) nanos = field.value;
  }
  if (seconds === null || seconds <= 0) return null;
  return seconds * 1000 + Math.floor((nanos ?? 0) / 1e6);
}

function usageFrom(buffer: Buffer): AgyStepUsage | null {
  const fields = scanFields(buffer);
  if (fields === null) return null;
  const values = new Map<number, number>();
  for (const field of fields) {
    if (field.wire !== 0) continue;
    values.set(field.number, field.value);
  }
  const output = values.get(3) ?? 0;
  const text = values.get(10) ?? 0;
  const thinking = values.get(9) ?? 0;
  if (output <= 0 && (values.get(2) ?? 0) <= 0) {
    return null;
  }
  return {
    input_tokens: values.get(2) ?? 0,
    output_tokens: output,
    cache_read_tokens: values.get(5) ?? 0,
    text_tokens: text,
    thinking_tokens: thinking,
  };
}

export function decodeStepMetadata(
  metadata: Buffer,
): AgyStepTiming | null {
  let started: number | null = null;
  let firstToken: number | null = null;
  let finished: number | null = null;
  let usage: AgyStepUsage | null = null;
  const top = scanFields(metadata);
  if (top === null) return null;
  for (const field of top) {
    if (field.wire !== 2) continue;
    const payload = metadata.subarray(field.start, field.end);
    if (field.number === 1) started = timestampMs(payload);
    else if (field.number === 6) firstToken = timestampMs(payload);
    else if (field.number === 7) finished = timestampMs(payload);
    else if (field.number === 9) usage = usageFrom(payload);
  }
  if (started === null) return null;
  return {
    // A partial write can leave a timestamp pair out of order; never surface
    // a negative span.
    started_ms: started,
    first_token_ms:
      firstToken !== null && firstToken >= started ? firstToken : null,
    finished_ms: finished !== null && finished >= started ? finished : null,
    usage,
  };
}

/** Stable-ish signature so callers can skip re-reading an unchanged DB. */
export function timingSignature(dbPath: string): string | null {
  try {
    const stat = fs.statSync(dbPath);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

/**
 * Read `steps.metadata` for a conversation. Returns an empty table whenever
 * the database is missing, locked, or built by a schema we do not recognize.
 */
export function readAgyTiming(dbPath: string): AgyTimingTable {
  const signature = timingSignature(dbPath);
  if (signature === null) return emptyTimingTable();
  const cached = timingCache.get(dbPath);
  if (cached !== undefined && cached.signature === signature) {
    return cached;
  }
  const sqlite = loadSqliteWithWarning();
  if (sqlite === null) return emptyTimingTable();
  let db: InstanceType<NodeSqliteModule["DatabaseSync"]> | null = null;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT idx, metadata FROM steps WHERE metadata IS NOT NULL")
      .all() as Array<{ idx: number; metadata: Uint8Array | null }>;
    const steps = new Map<number, AgyStepTiming>();
    for (const row of rows) {
      if (row.metadata === null || row.metadata === undefined) continue;
      const index = Number(row.idx);
      if (!Number.isFinite(index)) continue;
      const decoded = decodeStepMetadata(
        Buffer.isBuffer(row.metadata)
          ? row.metadata
          : Buffer.from(row.metadata as Uint8Array),
      );
      if (decoded !== null) steps.set(index, decoded);
    }
    const table = { steps, signature };
    if (timingCache.size >= TIMING_CACHE_LIMIT) {
      const oldest = timingCache.keys().next().value;
      if (oldest !== undefined) timingCache.delete(oldest);
    }
    timingCache.set(dbPath, table);
    return table;
  } catch {
    return emptyTimingTable();
  } finally {
    try {
      db?.close();
    } catch {
      // already closed / never opened
    }
  }
}

/**
 * Fail-isolated helper to read native AGY step timing for one conversation.
 * Any SQLite, protobuf, or injected reader error degrades to an empty table.
 */
export function readConversationTiming(
  antigravityDir: string,
  conversationId: string,
  reader: ((id: string) => AgyTimingTable) | null,
): AgyTimingTable {
  try {
    if (reader !== null) {
      return reader(conversationId);
    }
    return readAgyTiming(
      path.join(antigravityDir, "conversations", `${conversationId}.db`),
    );
  } catch {
    return emptyTimingTable();
  }
}

/** Fail-isolated signature for `<antigravity>/conversations/<id>.db`. */
export function conversationTimingSignature(
  antigravityDir: string,
  conversationId: string,
): string {
  try {
    return (
      timingSignature(
        path.join(antigravityDir, "conversations", `${conversationId}.db`),
      ) ?? "missing"
    );
  } catch {
    return "missing";
  }
}
